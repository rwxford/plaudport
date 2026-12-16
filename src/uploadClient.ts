import { config, getDeviceId, isAllowedHost } from "./config.js";
import { unwrapValue } from "./env.js";
import { readTokenExpiry } from "./jwt.js";
import { randomBytes, randomUUID } from "node:crypto";

/**
 * Client for Plaud's audio upload flow (web app v4, observed 2026-12-15).
 * See docs/UPLOAD-API.md. All endpoint knowledge lives here (NFR4).
 *
 *   0. GET  /team-app/workspaces/list             -> pick the Personal workspace
 *   1. POST /file-app/v4/upload/create            -> part URLs + upload_id
 *   2. PUT  each part to S3                       -> an ETag per part
 *      (POST /file-app/v4/upload/refresh-url re-issues an expired part URL)
 *   3. POST /file-app/v4/upload/merge-part        -> reassemble
 *   4. POST /file-app/v4/upload/confirm-audio-web -> the recording exists
 *
 * Authenticated by the Authorization bearer plus x-device-id. Every call in
 * 1–4 is scoped to one workspace by `x-scope-type: workspace` + `x-scope-id`;
 * that scope is what decides where the recording lands, so it is resolved from
 * Plaud's own workspace list and never taken from whatever tab was open.
 *
 * The pre-v4 flow (/file/get_upload_presigned_url, merge_multipart,
 * confirm_upload, authenticated by `x-pld-user`) is gone from the web app.
 */

/**
 * S3's multipart minimum, and the web app's default chunk size. Every part
 * except the last MUST be at least this big or S3 refuses to reassemble.
 * upload/create may state its own `chunk_size`; that wins when present.
 */
export const PART_SIZE = 5 * 1024 * 1024;

export interface PartRange {
  start: number;
  end: number;
  partNumber: number;
}

/**
 * Byte ranges for a multipart upload: `partSize` each, remainder last.
 * `partCount` is what Plaud asked for; a mismatch means our idea of the part
 * size is out of date, so the caller is told rather than quietly guessing.
 */
export function planParts(totalBytes: number, partCount: number, partSize = PART_SIZE): PartRange[] {
  const ranges: PartRange[] = [];
  for (let i = 0; i < partCount; i++) {
    const start = i * partSize;
    if (start >= totalBytes && i > 0) break;
    ranges.push({ start, end: Math.min(start + partSize, totalBytes), partNumber: i + 1 });
  }
  return ranges;
}

export interface UploadSession {
  uploadId: string;
  partUrls: string[];
  partSize: number;
}

export interface UploadedPart {
  etag: string;
  part_number: number;
}

export interface ConfirmedFile {
  file_id?: string;
  upload_id?: string;
  node_id?: string;
  folder_node_id?: string;
  task_status?: number;
}

export interface Workspace {
  workspace_id?: string;
  workspace_type?: string | number;
  status?: string;
  name?: string;
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    /** Plaud's body status when it explicitly refused the call. Undefined for
     *  network failures and unreadable replies, where the outcome is unknown. */
    readonly plaudStatus?: number,
    /** HTTP status when object storage refused a part PUT. */
    readonly storageStatus?: number,
  ) {
    super(message);
  }
}

/** Plaud's body status when a confirm is refused because the name is taken. */
export const FILE_NAME_CONFLICT = -1800413;

const WEB_APP_ORIGIN = "https://web.plaud.ai";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** IANA time zone name, sent as `x-timezone-iana`. */
export function ianaTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** UTC offset in hours (e.g. -4). Used by import:audio's date reporting. */
export function utcOffsetHours(date = new Date()): number {
  return -date.getTimezoneOffset() / 60;
}

/**
 * A new recording's id, minted by the client as the web app does: `f_` plus the
 * 16 bytes of a UUIDv7 in hex. The leading 48 bits are the time in ms, which is
 * why observed ids sort by creation time.
 */
export function newFileId(now = Date.now(), random: Buffer = randomBytes(10)): string {
  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(now, 0, 6);
  random.copy(bytes, 6, 0, 10);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  return `f_${bytes.toString("hex")}`;
}

/**
 * The Personal workspace from Plaud's workspace list: the one active workspace
 * of type 0. Type 1 is a team workspace. Anything ambiguous is refused, because
 * this choice decides who can see an imported customer recording (PRD O6).
 * Evidence for "type 0 is Personal": the owner's account lists one type-0
 * workspace (one member, the one the web app uploads into from Personal) and
 * one type-1 team workspace — observed 2026-12-15, see docs/UPLOAD-API.md.
 */
export function pickPersonalWorkspace(workspaces: Workspace[] | undefined): string {
  const personal = (workspaces ?? []).filter(
    (w) => String(w.workspace_type) === "0" && w.status === "active" && typeof w.workspace_id === "string",
  );
  if (personal.length !== 1) {
    throw new UploadError(
      personal.length === 0
        ? "Plaud did not list an active Personal workspace for this account."
        : `Plaud listed ${personal.length} active Personal workspaces; refusing to guess which one to import into.`,
      "Nothing was uploaded. Open web.plaud.ai, check your workspaces, and report the counts (not the ids).",
    );
  }
  return personal[0]!.workspace_id!;
}

/**
 * fetch throws a bare TypeError when the network fails, which reaches the user
 * as an unreadable stack trace. Turn it into something that says what happened.
 */
async function withNetworkErrors(host: string, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    const cause = (e as { cause?: { code?: string } })?.cause?.code ?? (e as Error)?.name;
    const hint =
      cause === "ENOTFOUND" || cause === "EAI_AGAIN"
        ? "Check your internet connection or DNS."
        : cause === "ECONNREFUSED"
          ? "Nothing is listening there. Check PLAUD_SHARE_API_BASE in .env."
          : cause === "TimeoutError"
            ? "The upload timed out. A slow connection may need a larger PLAUD_REQUEST_TIMEOUT_MS."
            : undefined;
    throw new UploadError(`Could not reach ${host}${cause ? ` (${cause})` : ""}`, hint);
  }
}

function requireAuth(): string {
  const auth = unwrapValue(process.env.PLAUD_AUTH ?? "");
  if (auth.length < 10) {
    throw new UploadError(
      "PLAUD_AUTH is not set.",
      "Reload your Personal workspace at web.plaud.ai with the PlaudPort extension installed, or use `npm run set:auth`. See docs/CHROME-AUTH.md.",
    );
  }
  // Accepts a bare token or a full "Bearer x" value — people copy both.
  return /^bearer /i.test(auth) ? auth : `Bearer ${auth}`;
}

export function apiHeaders(scopeId?: string, extra: Record<string, string> = {}): Record<string, string> {
  const cookie = unwrapValue(process.env.PLAUD_COOKIE ?? "");
  return {
    ...(cookie ? { cookie } : {}),
    authorization: requireAuth(),
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    "app-language": "en",
    "app-platform": "web",
    "edit-from": "web",
    origin: WEB_APP_ORIGIN,
    referer: `${WEB_APP_ORIGIN}/`,
    "user-agent": BROWSER_UA,
    "x-device-id": getDeviceId(),
    "x-request-id": randomUUID(),
    "x-timezone-iana": ianaTimezone(),
    ...(scopeId ? { "x-scope-type": "workspace", "x-scope-id": scopeId } : {}),
    ...extra,
  };
}

async function callJson<T>(method: "GET" | "POST", path: string, body: unknown, scopeId?: string): Promise<T> {
  const url = `${config.shareApiBase}${path}`;
  const host = new URL(url).host;
  if (!isAllowedHost(host)) throw new UploadError(`SSRF guard: host not allowlisted: ${host.toLowerCase()}`);

  // The web app tags upload calls with an extra `edit_from: web4` header.
  const extra: Record<string, string> = method === "POST" ? { "content-type": "application/json" } : {};
  if (path.startsWith("/file-app/v4/upload/")) extra.edit_from = "web4";
  const headers = apiHeaders(scopeId, extra);

  const res = await withNetworkErrors(host, () =>
    fetch(url, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    }),
  );

  const text = await res.text();
  if (!res.ok) {
    throw new UploadError(
      `HTTP ${res.status} from ${path}${text ? `\nResponse: ${text.slice(0, 200)}` : ""}`,
      res.status === 401 || res.status === 403
        ? "Your Plaud login is wrong or expired. Reload your Personal workspace at web.plaud.ai, or use `npm run set:auth`."
        : undefined,
    );
  }

  let parsed: { status?: number; msg?: string; message?: string; data?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UploadError(`${path} returned something that isn't JSON.`);
  }

  // Plaud reports failure in the body, not the HTTP status.
  if (typeof parsed.status === "number" && parsed.status !== 0) {
    const message = parsed.msg ?? parsed.message ?? "no message";
    // -419 is Plaud's expired-session code; the bearer lasts roughly a day.
    const hint =
      parsed.status === -419 || /expired/i.test(message)
        ? "Your PLAUD_AUTH has expired. Reload Plaud in Chrome with credential sync enabled, then re-run.\n" +
          "Plaud's bearer token lasts about 24 hours. `npm run check:auth` shows the expiry before you upload."
        : parsed.status === -3900
          ? "The Authorization header is malformed — check for stray brackets or quotes around the value."
          : parsed.status === FILE_NAME_CONFLICT
            ? "Personal already has a recording with this title. Nothing was created. Rename or remove the existing one, or import with a different --title."
            : undefined;
    throw new UploadError(`${path} reported status ${parsed.status}: ${message}`, hint, parsed.status);
  }
  return parsed.data as T;
}

/**
 * Fail before uploading anything if the bearer token is already expired.
 * Discovering that after pushing 9 MB of parts wastes time and bandwidth, and
 * the token says so itself.
 */
export function assertTokenUsable(): void {
  const auth = unwrapValue(process.env.PLAUD_AUTH ?? "");
  const expiry = auth ? readTokenExpiry(auth) : null;
  if (expiry?.expired) {
    throw new UploadError(
      `PLAUD_AUTH expired ${expiry.relative} (${expiry.expiresAt.toISOString().replace("T", " ").slice(0, 16)} UTC).`,
      "Reload Plaud in Chrome with credential sync enabled, or use `npm run set:auth`. See docs/CHROME-AUTH.md.",
    );
  }
}

export async function listWorkspaces(): Promise<Workspace[]> {
  const data = await callJson<{ workspaces?: Workspace[] }>("GET", "/team-app/workspaces/list", undefined);
  return data?.workspaces ?? [];
}

/**
 * The Personal workspace id, read from Plaud. Read-only, so it doubles as the
 * connection check: it proves Plaud accepts the login without creating anything.
 */
export async function resolvePersonalWorkspace(): Promise<string> {
  return pickPersonalWorkspace(await listWorkspaces());
}

export interface CreateUploadOptions {
  /** Shown in Plaud; sent without a file extension, as the web app does. */
  fileName: string;
  fileSize: number;
  /** MIME type, e.g. audio/mpeg. */
  fileType?: string;
  fileExtension?: string;
}

/** Strip a trailing file extension; the web app sends names without one. */
export function displayName(name: string): string {
  const stripped = name.replace(/\.[a-z0-9]{1,5}$/i, "").trimEnd();
  return stripped || name;
}

export async function createUpload(scopeId: string, opts: CreateUploadOptions): Promise<UploadSession> {
  const data = await callJson<{ upload_id?: string; part_urls?: string[]; total_chunks?: number; chunk_size?: number }>(
    "POST",
    "/file-app/v4/upload/create",
    {
      file_name: displayName(opts.fileName),
      file_size: opts.fileSize,
      file_type: opts.fileType ?? "audio/mpeg",
      file_extension: opts.fileExtension ?? "mp3",
    },
    scopeId,
  );
  if (!data?.upload_id || !data.part_urls?.length) {
    throw new UploadError("Plaud did not return a usable upload target.");
  }
  if (typeof data.total_chunks === "number" && data.total_chunks !== data.part_urls.length) {
    throw new UploadError(`Plaud returned ${data.part_urls.length} part URLs for ${data.total_chunks} parts.`);
  }
  return { uploadId: data.upload_id, partUrls: data.part_urls, partSize: data.chunk_size ?? PART_SIZE };
}

/** Ask for a fresh presigned URL for one part, when the first has expired. */
export async function refreshPartUrl(scopeId: string, uploadId: string, partNumber: number): Promise<string> {
  const data = await callJson<{ part_url?: string }>(
    "POST",
    "/file-app/v4/upload/refresh-url",
    { upload_id: uploadId, part_number: partNumber },
    scopeId,
  );
  if (!data?.part_url) throw new UploadError(`Plaud did not re-issue an upload URL for part ${partNumber}.`);
  return data.part_url;
}

/** PUT one part and return its ETag, which merge-part needs. */
export async function uploadPart(partUrl: string, partNumber: number, body: Buffer): Promise<UploadedPart> {
  const host = new URL(partUrl).host;
  if (!isAllowedHost(host)) {
    throw new UploadError(
      `Refusing to upload to ${host}: not in PLAUD_ALLOWED_HOSTS.`,
      `If Plaud has moved its bucket, add it:  PLAUD_ALLOWED_HOSTS=${config.allowedHosts.join(",")},${host}`,
    );
  }

  const res = await withNetworkErrors(host, () =>
    fetch(partUrl, {
      method: "PUT",
      body: new Uint8Array(body),
      // A part can be 5 MB over a slow uplink.
      signal: AbortSignal.timeout(Math.max(config.requestTimeoutMs, 600_000)),
    }),
  );

  if (!res.ok) {
    throw new UploadError(
      `Part ${partNumber} rejected by storage: HTTP ${res.status}`,
      res.status === 403 ? "Presigned upload URLs expire quickly. Start the upload again." : undefined,
      undefined,
      res.status,
    );
  }

  const etag = res.headers.get("etag");
  if (!etag) throw new UploadError(`Storage returned no ETag for part ${partNumber}; cannot reassemble.`);
  return { etag: etag.replace(/"/g, ""), part_number: partNumber };
}

export async function mergeParts(scopeId: string, uploadId: string, parts: UploadedPart[]): Promise<void> {
  await callJson("POST", "/file-app/v4/upload/merge-part", { upload_id: uploadId, parts }, scopeId);
}

export interface ConfirmOptions {
  fileId: string;
  uploadId: string;
  fileName: string;
  /** Epoch ms. This is what dates the recording — pass the ORIGINAL meeting time. */
  startTime: number;
}

/** Web uploads carry this scene source (101), as before v4. */
export const SCENE_SOURCE_WEB = 101;

export async function confirmAudio(scopeId: string, opts: ConfirmOptions): Promise<ConfirmedFile> {
  return callJson<ConfirmedFile>(
    "POST",
    "/file-app/v4/upload/confirm-audio-web",
    {
      file_id: opts.fileId,
      upload_id: opts.uploadId,
      file_name: displayName(opts.fileName),
      start_time: opts.startTime,
      scene_source: SCENE_SOURCE_WEB,
      // The workspace's top level, as the web app sends from the recordings list.
      target_node_id: "root",
    },
    scopeId,
  );
}
