import { config, getDeviceId, isAllowedHost } from "./config.js";
import { unwrapValue } from "./env.js";
import { readTokenExpiry } from "./jwt.js";
import { randomBytes, randomUUID } from "node:crypto";

/**
 * Client for Plaud's audio upload flow (web app v4, observed 2026-12-15).
 * See docs/UPLOAD-API.md. All endpoint knowledge lives here (NFR4).
 *
 *   0. GET  /user-app/profile/workspace/me        -> confirm the bearer's Personal workspace
 *   1. POST /file-app/v4/upload/create            -> part URLs + upload_id
 *   2. PUT  each part to S3                       -> an ETag per part
 *      (POST /file-app/v4/upload/refresh-url re-issues an expired part URL)
 *   3. POST /file-app/v4/upload/merge-part        -> reassemble
 *   4. GET  /file-app/v4/folders/children         -> find the Imports folder
 *   5. POST /file-app/v4/upload/confirm-audio-web -> the recording exists, in Imports
 *
 * Authenticated by the Authorization bearer plus x-device-id. Every call in
 * 1–4 is scoped to one workspace by `x-scope-type: workspace` + `x-scope-id`;
 * that scope is what decides where the recording lands, so it is taken from the
 * bearer (a workspace token naming its workspace), required to be Personal, and
 * confirmed by Plaud — never taken from whatever tab was open.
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
 * The Personal workspace the bearer was issued for. A v4 bearer is a
 * workspace token: its payload names the workspace (`wid`) and its type
 * (`wtype`). Type "0" is Personal, "1" a team workspace (the same values as
 * `workspace_type` in Plaud's workspace list; observed 2026-12-15). The upload
 * scope is taken from here, never from whichever tab was open, and anything
 * other than a non-blank Personal id is refused, because this decides who can
 * see an imported customer recording (PRD O6).
 */
export function personalScopeFromBearer(auth: string): string {
  let claims: { wid?: unknown; wtype?: unknown } = {};
  try {
    const payload = auth.replace(/^bearer\s+/i, "").trim().split(".")[1] ?? "";
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    // fall through to the refusal below
  }
  const wid = typeof claims.wid === "string" ? claims.wid.trim() : "";
  if (!/^ws_[A-Za-z0-9]+$/.test(wid)) {
    throw new UploadError(
      "This Plaud login does not name a workspace, so there is no safe place to import into.",
      "Nothing was uploaded. Reload your Personal workspace at web.plaud.ai so the extension saves a current login.",
    );
  }
  if (String(claims.wtype) !== "0") {
    throw new UploadError(
      "This Plaud login belongs to a team workspace, not Personal.",
      "Nothing was uploaded. In Plaud, switch to your Personal workspace and reload the page, then try again.",
    );
  }
  return wid;
}

/** A scope id every upload call must carry; refuses rather than send unscoped. */
function requireScope(scopeId: string): string {
  if (typeof scopeId !== "string" || !/^ws_[A-Za-z0-9]+$/.test(scopeId.trim())) {
    throw new UploadError("Refusing to call Plaud's upload API without a Personal workspace scope.");
  }
  return scopeId.trim();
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
  if (path.startsWith("/file-app/v4/upload/")) {
    extra.edit_from = "web4";
    scopeId = requireScope(scopeId ?? "");
  }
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
            ? "Personal already has a recording with this title. Nothing was created. To add a copy anyway, import again with --extra-copy (or Import again on the web page); or use a different --title."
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

/**
 * The Personal workspace id, from the bearer, confirmed by Plaud: a scoped,
 * read-only `workspace/me` must report the same workspace. It doubles as the
 * connection check — it proves Plaud accepts the login and creates nothing.
 * (`/team-app/workspaces/list` answers a workspace token with "invalid
 * request", 2026-12-15, so it is not used.)
 */
export async function resolvePersonalWorkspace(): Promise<string> {
  const scope = personalScopeFromBearer(requireAuth());
  const me = await callJson<{ basic?: { workspace_id?: string } }>("GET", "/user-app/profile/workspace/me", undefined, scope);
  if (me?.basic?.workspace_id !== scope) {
    throw new UploadError(
      "Plaud did not confirm the Personal workspace this login names.",
      "Nothing was uploaded. Reload your Personal workspace at web.plaud.ai and try again.",
    );
  }
  return scope;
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

/** Plaud's system folder kinds (web app enum, 2026-12): 1 Recordings, 2 Imports, 4 Trash, 6 Welcome. */
export const SYSTEM_FOLDER_IMPORT = 2;
const NODE_TYPE_FOLDER = 1;

interface FolderItem {
  node_id?: string;
  type?: number;
  system_folder_type?: number;
}

/**
 * The Imports system folder's node id in the scoped workspace, or undefined if
 * there is none. The web app uploads into it (it looks up the root folder with
 * system_folder_type IMPORT); uploading to "root" instead puts each recording
 * in its own new top-level folder. Read-only.
 */
export async function findImportsFolder(scopeId: string): Promise<string | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ node_id: "root", page_size: "100", ...(cursor ? { cursor } : {}) });
    const data = await callJson<{ items?: FolderItem[]; next_cursor?: string }>(
      "GET",
      `/file-app/v4/folders/children?${query}`,
      undefined,
      requireScope(scopeId),
    );
    const found = (data?.items ?? []).find(
      (i) => i.type === NODE_TYPE_FOLDER && i.system_folder_type === SYSTEM_FOLDER_IMPORT && typeof i.node_id === "string" && i.node_id.trim(),
    );
    if (found) return found.node_id!.trim();
    if (!data?.next_cursor || data.next_cursor === cursor) return undefined;
    cursor = data.next_cursor;
  }
  return undefined;
}

export interface ConfirmOptions {
  fileId: string;
  uploadId: string;
  fileName: string;
  /** Epoch ms. This is what dates the recording — pass the ORIGINAL meeting time. */
  startTime: number;
  /** Only for an explicit extra copy: let Plaud keep both on a title clash.
   *  Without it a clash is refused (status -1800413), which is the default. */
  keepBoth?: boolean;
  /** Folder to create the recording in (the Imports folder). Omitted: Plaud's default. */
  targetNodeId?: string;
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
      // The Imports folder when there is one, as the web app does; otherwise
      // left to Plaud. ("root" would put each recording in its own new folder.)
      ...(opts.targetNodeId ? { target_node_id: opts.targetNodeId } : {}),
      ...(opts.keepBoth ? { conflict_strategy: "keep_both" } : {}),
    },
    scopeId,
  );
}
