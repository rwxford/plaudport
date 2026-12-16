import { config, getDeviceId, isAllowedHost } from "./config.js";
import type { ShareRef } from "./shareUrl.js";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";

/**
 * Client for Plaud's public share API.
 *
 *   GET https://api.plaud.ai/share/v4/access/<pub_id>::<token>
 *
 * Two response formats have been seen at that path:
 *   - 2026-10-28: { status, data_file: { filename, trans_result, … } }, audio
 *     from a second call to …/audio -> { temp_url }.
 *   - 2026-12-15 (web app v4): { status, data: { node, meta, objects[] } }, where
 *     each object (AUDIO_TRANSCODED, TRANSCRIPT, POLISHED_TRANSCRIPT, SUMMARY,
 *     OUTLINE) carries a presigned `content_url`. fetchShareDetail downloads the
 *     text objects and returns the older ShareDetail shape, so the archive and
 *     its formats do not change.
 *
 * No login, no bearer token: holding the share link is the authorisation, which
 * is exactly what makes a share link work in a browser with no Plaud account.
 *
 * Unofficial and undocumented — if Plaud changes it, it changes here and nowhere
 * else (NFR4). See docs/SHARE-API.md for the recorded response shape.
 */

// Base URL comes from config (PLAUD_SHARE_API_BASE), defaulting to api.plaud.ai.

/** Utterance in the raw or AI-polished transcript. */
export interface Utterance {
  content?: string;
  speaker?: string;
  original_speaker?: string;
  start_time?: number;
  end_time?: number;
}

export interface OutlineTopic {
  topic?: string;
  start_time?: number;
  end_time?: number;
}

export interface ShareNote {
  data_id?: string;
  data_type?: string | number;
  data_title?: string;
  data_tab_name?: string;
  data_content?: string;
}

export interface ShareDetail {
  status?: number;
  object_type?: string;
  owner_name?: string;
  is_audio?: number;
  is_trans?: number;
  is_ai_content?: number;
  data_file?: {
    id?: string;
    filename?: string;
    start_time?: number;
    duration?: number;
    file_language?: string;
    trans_result?: Utterance[];
    transaction_polish?: Utterance[];
    outline_result?: OutlineTopic[];
    notes_list?: ShareNote[];
  };
  /**
   * Added by PlaudPort, not Plaud: text artifacts a v4 share listed but that
   * could not be downloaded. The rest of the share is still archived; a backup
   * with any entry here is incomplete and is not uploaded.
   */
  artifact_errors?: string[];
  /** Added by PlaudPort: the data_file fields whose artifact failed, matching artifact_errors. */
  artifact_failed?: ShareTextField[];
}

/** The data_file fields a v4 share's text artifacts fill. */
export type ShareTextField = "trans_result" | "transaction_polish" | "outline_result" | "notes_list";

/** One object of a v4 share: a presigned URL to one artifact. */
export interface ShareObject {
  object_id?: string;
  object_type?: string;
  content_id?: string;
  content_url?: string;
  mime_type?: string;
  language?: string;
  task_status?: number;
}

/** The v4 (2026-12) share response, before normalization. */
export interface ShareV4Body {
  status?: number;
  data?: {
    node?: { node_id?: string; name?: string; created_at_show_ms?: number };
    meta?: { file_id?: string; file_type?: string; duration?: number; start_time?: number; task_status?: number };
    objects?: ShareObject[];
  };
}

export function isShareV4(body: unknown): body is ShareV4Body {
  return Array.isArray((body as ShareV4Body)?.data?.objects);
}

export class ShareApiError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

/**
 * The headers Plaud's web app sends on every share call, recorded from a working
 * request (docs/SHARE-API.md).
 *
 * These are not optional: a request without `origin`/`referer`/`user-agent` gets
 * a 403, even though the endpoint needs no authentication. The API is gated on
 * looking like the web app, not on who you are. x-device-id and x-request-id are
 * values the client makes up; nothing is authenticated by them.
 */
const WEB_APP_ORIGIN = "https://web.plaud.ai";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

function shareHeaders(): Record<string, string> {
  let timezone = "UTC";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    /* keep UTC */
  }
  return {
    accept: "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    "app-language": "en",
    "app-platform": "web",
    "edit-from": "web",
    origin: WEB_APP_ORIGIN,
    referer: `${WEB_APP_ORIGIN}/`,
    timezone,
    "user-agent": BROWSER_UA,
    "x-device-id": getDeviceId(),
    "x-request-id": randomUUID(),
    // The v4 web app sends the timezone as x-timezone-iana (observed 2026-10-28).
    // We keep `timezone` too; an extra header is harmless and covers both shapes.
    "x-timezone-iana": timezone,
  };
}

async function getJson<T>(url: string): Promise<T> {
  const host = new URL(url).host;
  if (!isAllowedHost(host)) throw new ShareApiError(`SSRF guard: host not allowlisted: ${host.toLowerCase()}`);

  const res = await fetch(url, { headers: shareHeaders(), signal: AbortSignal.timeout(config.requestTimeoutMs) });

  if (!res.ok) {
    // The body usually says which of the two it is, so show a little of it.
    const body = (await res.text().catch(() => "")).trim().replace(/\s+/g, " ").slice(0, 200);
    const hint =
      res.status === 403
        ? "Two things cause a 403 here: the link was revoked, or Plaud rejected the shape of our request.\n" +
          "If the link still opens in a browser, it is the latter — Plaud changed what it expects, and\n" +
          "src/shareClient.ts needs its headers updated from a fresh browser capture (docs/SHARE-API.md)."
        : res.status === 404
          ? "The share was deleted, or the id is wrong. Open the link in a browser to check."
          : res.status >= 500
            ? "Plaud is having trouble; try again shortly."
            : undefined;
    throw new ShareApiError(`HTTP ${res.status} from ${host}${body ? `\nResponse: ${body}` : ""}`, hint);
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ShareApiError("The share API returned something that isn't JSON.");
  }

  // Plaud signals application-level failure with a non-zero `status`, even on 200.
  const status = (body as { status?: number })?.status;
  if (typeof status === "number" && status !== 0) {
    // Surface Plaud's own words. On an error the body is error metadata, not the
    // meeting content, so it is safe to show — and the `message` usually says
    // exactly why (expired, revoked, needs login, API shape changed…).
    const b = body as { msg?: unknown; message?: unknown; detail?: unknown };
    const plaudMessage = [b.msg, b.message, b.detail].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const raw = JSON.stringify(body).replace(/\s+/g, " ").slice(0, 300);
    throw new ShareApiError(
      `The share API reported status ${status}${plaudMessage ? `: ${plaudMessage}` : ""}.`,
      `Full response: ${raw}\n` +
        "If the link still opens in a browser, Plaud likely changed its share API for this\n" +
        "kind of link; src/shareClient.ts may need its endpoint updated (docs/SHARE-API.md).",
    );
  }
  return body as T;
}

// Plaud bumped this to /share/v4/ (observed 2026-10-28). The older /share/access/
// now returns {status:40400,"Share not found"} for links that still open in a
// browser. Host, the <pub_id>::<token> reference, and the no-auth model are
// unchanged — only the path is versioned. See docs/SHARE-API.md.
const accessUrl = (ref: ShareRef) => `${config.shareApiBase}/share/v4/access/${ref.shareId}::${ref.accessToken}`;

/** The largest text artifact we will download from a share (a long transcript is a few MB). */
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

/** Read a response body, cancelling it as soon as it passes `limit` bytes. */
async function readCapped(res: Response, limit: number, what: string): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw new ShareApiError(`The share's ${what} is unexpectedly large (${declared} bytes).`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch {
      // The body broke off after the headers (connection reset, timeout).
      throw new ShareApiError(`The download of the share's ${what} was interrupted.`, "Run the command again to retry it.");
    }
    const { done, value } = step;
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new ShareApiError(`The share's ${what} is unexpectedly large (over ${limit} bytes).`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** Download one presigned share artifact as text, un-gzipping it if needed. */
async function downloadArtifact(url: string, what: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ShareApiError(`The share's ${what} link is not a URL.`);
  }
  if (!isAllowedHost(u.host)) {
    throw new ShareApiError(
      `Refusing to download the share's ${what} from ${u.host}: not in PLAUD_ALLOWED_HOSTS.`,
      `If Plaud has moved its storage, add it deliberately:  PLAUD_ALLOWED_HOSTS=${config.allowedHosts.join(",")},${u.host}`,
    );
  }
  // Presigned: no app headers, and none of ours should go to storage.
  // Redirects are refused, as in the pull downloader: fetch would otherwise
  // follow them to a host the allowlist never saw.
  let res: Response;
  try {
    res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(config.requestTimeoutMs) });
  } catch {
    throw new ShareApiError(`Could not download the share's ${what} (network error, timeout, or a redirect, which is refused).`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ShareApiError(
      `HTTP ${res.status} downloading the share's ${what}.`,
      res.status === 403 ? "Its link may have expired; run the command again to get fresh ones." : undefined,
    );
  }
  const bytes = await readCapped(res, MAX_ARTIFACT_BYTES, what);
  // Some artifacts are stored gzipped (…json.gz) and served without a
  // content-encoding header; fetch has already inflated the rest.
  let raw: Buffer = bytes;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      raw = gunzipSync(bytes, { maxOutputLength: MAX_ARTIFACT_BYTES });
    } catch {
      throw new ShareApiError(`The share's ${what} could not be decompressed (corrupt, or over ${MAX_ARTIFACT_BYTES} bytes).`);
    }
  }
  return raw.toString("utf8");
}

async function downloadJsonArray<T>(obj: ShareObject | undefined, what: string): Promise<T[] | undefined> {
  if (!obj?.content_url) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await downloadArtifact(obj.content_url, what));
  } catch (e) {
    if (e instanceof ShareApiError) throw e;
    throw new ShareApiError(`The share's ${what} is not valid JSON.`);
  }
  if (!Array.isArray(parsed)) throw new ShareApiError(`The share's ${what} is not a list as expected.`);
  return parsed as T[];
}

const findObject = (body: ShareV4Body, type: string) =>
  body.data?.objects?.find((o) => o.object_type === type && typeof o.content_url === "string" && o.content_url);

/**
 * Turn a v4 share into the ShareDetail shape the archive already writes.
 * Text artifacts are downloaded now; the audio URL is not (it is fetched fresh
 * by fetchShareAudioUrl right before downloading, because it expires).
 */
export async function normalizeShareV4(body: ShareV4Body): Promise<ShareDetail> {
  const data = body.data ?? {};
  const audio = findObject(body, "AUDIO_TRANSCODED") ?? findObject(body, "AUDIO");
  const transcript = findObject(body, "TRANSCRIPT");
  const polished = findObject(body, "POLISHED_TRANSCRIPT");
  const outline = findObject(body, "OUTLINE");
  const summary = findObject(body, "SUMMARY");

  // Each artifact is fetched on its own: one expired or broken link must not
  // cost the others, nor stop the audio being fetched afterwards.
  const errors: string[] = [];
  const failed: ShareTextField[] = [];
  const keep = async <T>(field: ShareTextField, p: Promise<T>): Promise<T | undefined> => {
    try {
      return await p;
    } catch (e) {
      if (!(e instanceof ShareApiError)) throw e;
      errors.push(e.hint ? `${e.message} ${e.hint}` : e.message);
      failed.push(field);
      return undefined;
    }
  };
  const [trans, polish, topics, summaryText] = await Promise.all([
    keep("trans_result", downloadJsonArray<Utterance>(transcript, "transcript")),
    keep("transaction_polish", downloadJsonArray<Utterance>(polished, "polished transcript")),
    keep("outline_result", downloadJsonArray<OutlineTopic>(outline, "outline")),
    summary?.content_url ? keep("notes_list", downloadArtifact(summary.content_url, "summary")) : Promise.resolve(undefined),
  ]);

  return {
    status: body.status ?? 0,
    object_type: "file",
    is_audio: audio ? 1 : 0,
    is_trans: trans?.length || polish?.length ? 1 : 0,
    is_ai_content: summaryText || topics?.length ? 1 : 0,
    data_file: {
      id: data.meta?.file_id,
      filename: data.node?.name,
      start_time: data.meta?.start_time,
      duration: data.meta?.duration,
      file_language: (transcript ?? polished)?.language,
      trans_result: trans,
      transaction_polish: polish,
      outline_result: topics,
      notes_list: summaryText?.trim() ? [{ data_type: "summary", data_title: "Summary", data_content: summaryText }] : undefined,
    },
    ...(errors.length ? { artifact_errors: errors, artifact_failed: failed } : {}),
  };
}

/** Metadata, transcript, outline and notes for a shared recording. */
export async function fetchShareDetail(ref: ShareRef): Promise<ShareDetail> {
  const body = await getJson<unknown>(accessUrl(ref));
  return isShareV4(body) ? normalizeShareV4(body) : (body as ShareDetail);
}

/**
 * A short-lived presigned URL for the recording's audio. Fetch it immediately
 * before downloading — it expires. v4 shares list it among their objects; the
 * older format needs a second call.
 */
export async function fetchShareAudioUrl(ref: ShareRef): Promise<string> {
  const body = await getJson<unknown>(accessUrl(ref));
  if (isShareV4(body)) {
    const audio = findObject(body, "AUDIO_TRANSCODED") ?? findObject(body, "AUDIO");
    if (!audio?.content_url) throw new ShareApiError("The share lists no audio.", "This share may be transcript-only.");
    return audio.content_url;
  }
  const old = await getJson<{ temp_url?: string }>(`${accessUrl(ref)}/audio`);
  if (!old.temp_url) {
    throw new ShareApiError("The share API returned no audio URL.", "This share may be transcript-only.");
  }
  return old.temp_url;
}
