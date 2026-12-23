import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hostnameOf } from "../hostname.js";
import {
  AuthError,
  SourceClosedError,
  SourceError,
  type PlaudText,
  type RecordingDetail,
  type RecordingSource,
  type RecordingSummary,
  type SourceStats,
  type TranscriptBlock,
  type TranscriptBlockName,
} from "./types.js";

/**
 * `plaud-mcp` adapter (FR2; P0-PLAN §5, P0-D1/D2).
 *
 * Drives Plaud's official `@plaud-ai/mcp` server over stdio. The package is
 * pin-installed once (doctor --install-mcp) and its entry exec'd directly — no
 * `npx` resolve per run (W1). It owns OAuth and token refresh; PlaudPort never
 * sees a token.
 *
 * The child gets a MINIMAL environment: PlaudPort's own .env holds PLAUD_* web
 * credentials and a PLAUD_API_BASE that the package would otherwise pick up as
 * its API base. Telemetry is always disabled (F9).
 */

export const PACKAGE = "@plaud-ai/mcp";

/** Env vars the child may inherit (proxies, CA bundles, locale, home). */
const PASS_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TZ",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
];

/**
 * The environment for the pinned MCP child: the minimal pass-through set,
 * telemetry off, and PlaudPort's validated host allowlist as the package's
 * linked-content filter. The package fetches note/transcript bodies behind
 * `data_link` itself, and only filters their hosts when
 * PLAUD_DATA_LINK_ALLOWED_HOSTS is set (NFR2; Codex review of a76bb6a, F1).
 * PLAUD_DATA_LINK_ALLOW_INSECURE is never passed.
 */
export function mcpChildEnv(allowedHosts: readonly string[], parent: Record<string, string | undefined> = process.env): Record<string, string> {
  // The package matches BARE hostnames; PlaudPort's list may carry host:port
  // (e.g. notes.example.com:443). Normalize the same way isAllowedHost does
  // (Codex review of 7c26e4b, F3), and require something to remain.
  const hosts = [...new Set(allowedHosts.map(hostnameOf).filter(Boolean))];
  if (!hosts.length) throw new Error("the MCP child needs a non-empty host allowlist");
  return childEnv(parent, { PLAUD_DATA_LINK_ALLOWED_HOSTS: hosts.join(",") });
}

export function childEnv(parent: Record<string, string | undefined> = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_ENV) {
    const v = parent[k];
    if (v !== undefined) env[k] = v;
  }
  env.PLAUD_TELEMETRY_DISABLED = "1";
  return { ...env, ...extra };
}

/** Where the pinned package's entry script lives inside the managed dir. */
export function installedPackageDir(mcpDir: string): string {
  return join(mcpDir, "node_modules", ...PACKAGE.split("/"));
}

export function installedVersion(mcpDir: string): string | null {
  const p = join(installedPackageDir(mcpDir), "package.json");
  if (!existsSync(p)) return null;
  try {
    return (JSON.parse(readFileSync(p, "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

export function resolveEntry(mcpDir: string, explicitEntry = ""): string | null {
  if (explicitEntry) return existsSync(explicitEntry) ? explicitEntry : null;
  const pkgDir = installedPackageDir(mcpDir);
  const pj = join(pkgDir, "package.json");
  if (!existsSync(pj)) return null;
  const pkg = JSON.parse(readFileSync(pj, "utf8")) as { bin?: string | Record<string, string>; main?: string };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin ? Object.values(pkg.bin)[0] : pkg.main;
  if (!bin) return null;
  const entry = join(pkgDir, bin);
  return existsSync(entry) ? entry : null;
}

// --- response parsing --------------------------------------------------------

/**
 * The package wraps recording data in a randomly-named tag so instruction-like
 * text inside it cannot escape. We take ONLY the payload between the opening
 * tag and its exact closing tag, and treat it as data.
 */
export function unwrapUntrusted(text: string): string | null {
  // The preamble NAMES the tag (`<tag>`); the real opening tag carries
  // attributes (`<tag source="…">`). Anchor on the closing tag, then on the
  // attributed opening tag of that exact name.
  const close = /<\/(untrusted-user-data-[0-9a-f]+)>\s*(?:\n[\s\S]*)?$/.exec(text);
  const tag = close?.[1];
  if (!tag) return null;
  const end = text.lastIndexOf(`</${tag}>`);
  const open = new RegExp(`<${tag}\\s[^>]*>\\n?`).exec(text);
  if (!open || open.index + open[0].length > end) return null;
  return text.slice(open.index + open[0].length, end).replace(/\n$/, "");
}

/** Plaud timestamps may lack a zone (they are UTC) or be epoch numbers. */
export function normalizeTimestamp(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    const ms = v < 1e12 ? v * 1000 : v;
    return new Date(ms).toISOString();
  }
  if (typeof v !== "string") return null;
  const t = v.trim();
  const zoned = /\d{2}:\d{2}/.test(t) && !/(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/.test(t) ? `${t}Z` : t;
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const Stamp = z.union([z.string(), z.number()]).nullish();
const ListItem = z
  .object({
    id: z.string().min(1),
    name: z.string().nullish(),
    created_at: Stamp,
    start_at: Stamp,
    duration: z.number().nullish(),
    serial_number: z.string().nullish(),
  })
  .passthrough();
const ListResult = z.object({ data: z.array(ListItem) }).passthrough();
const FileResult = ListItem.extend({ presigned_url: z.string().nullish() });
/**
 * One page of a list block as the pinned package sends it. Every field the
 * consistency checks rely on is REQUIRED and typed: a page-shaped response
 * that does not match is a failed fetch, never an unpaginated block (Codex
 * review of 6416ec7).
 */
const TranscriptPage = z
  .object({
    next_cursor: z.string().min(1).nullable(),
    segments: z.array(z.unknown()).optional(),
    marks: z.array(z.unknown()).optional(),
    total: z.number().int().min(0),
    offset: z.number().int().min(0),
    returned: z.number().int().min(0),
  })
  .passthrough()
  .refine((p) => (p.segments === undefined) !== (p.marks === undefined), "exactly one of segments / marks");

/**
 * Is a FIRST response a page? Only pagination-specific keys decide it — a page
 * list (`segments` / `marks`), a `next_cursor`, or the pinned package's page
 * envelope (`file_id` with `block`). Generic words such as `total`, `offset`
 * or `returned` can appear in an ordinary unpaginated body (e.g. an outline
 * with a `total`), so they do not (Codex review of efb5f5c). Continuations
 * are always held to the strict page schema, whatever keys they carry.
 */
function isPageShaped(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as object;
  return "segments" in o || "marks" in o || "next_cursor" in o || ("file_id" in o && "block" in o);
}

function toSummary(item: z.infer<typeof ListItem>): RecordingSummary {
  const createdAt = normalizeTimestamp(item.created_at);
  const startAt = normalizeTimestamp(item.start_at) ?? createdAt;
  if (!startAt || !createdAt) throw new SourceError("recording without usable timestamps", "schema");
  return {
    id: item.id,
    name: item.name ?? null,
    startAt,
    createdAt,
    durationMs: item.duration ?? null,
    serialNumber: item.serial_number ?? null,
    raw: stripSecrets(item),
  };
}

const DROP = Symbol("drop");

/** A string that carries a signed-URL query (a bearer credential). */
const SIGNED_URL = /^https?:\/\/\S*[?&](X-Amz-Signature|X-Amz-Credential|Signature|Expires|OSSAccessKeyId)=/i;

/**
 * Remove presigned links from anything we persist or log: the known keys
 * (`presigned_url`, `data_link`) and any other string value that is a signed
 * URL. They are bearer credentials, valid for hours.
 */
export function stripSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripSecrets).filter((x) => x !== DROP);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === "presigned_url" || k === "data_link") continue;
      const s = stripSecrets(val);
      if (s !== DROP) out[k] = s;
    }
    return out;
  }
  if (typeof v === "string" && SIGNED_URL.test(v.trim())) return DROP;
  return v;
}

const AUTH_SIGNS = /not authenticated|please login|\b401\b|token refresh failed|unauthori[sz]ed/i;
const RATE_SIGN = /\b429\b|too many requests/i;
const RETRY_SIGN = /\b5\d\d\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up/i;

export const LOGIN_HINT =
  "Plaud is not logged in (or the saved login expired). Run `plaudport login` once — it opens your browser for Plaud's own sign-in — then `plaudport doctor`.";

export function classifyToolError(text: string): "auth" | "rate" | "retry" | "fatal" {
  if (AUTH_SIGNS.test(text)) return "auth";
  if (RATE_SIGN.test(text)) return "rate";
  if (RETRY_SIGN.test(text)) return "retry";
  return "fatal";
}

// --- the adapter ---------------------------------------------------------------

export interface PlaudMcpOptions {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Minimum spacing between tool calls (P0-PLAN §7: 250 ms). */
  minSpacingMs?: number;
  /** Base for exponential backoff on 429/5xx. */
  backoffBaseMs?: number;
  maxRetries?: number;
  requestTimeoutMs?: number;
}

export async function createPlaudMcpSource(opts: PlaudMcpOptions): Promise<RecordingSource & { callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<string>; pid(): number | null }> {
  const transport = new StdioClientTransport({
    command: opts.command,
    args: opts.args,
    env: opts.env ?? childEnv(),
    stderr: "pipe", // the package logs file ids; never echo it
  });
  transport.stderr?.on("data", () => {});
  const client = new Client({ name: "plaudport", version: "p0" });
  let closed = false;
  client.onclose = () => {
    closed = true;
  };
  try {
    await client.connect(transport);
  } catch (e) {
    throw new SourceError(`could not start the Plaud MCP server (${(e as Error).name})`, "mcp_spawn");
  }

  const spacing = opts.minSpacingMs ?? 250;
  const base = opts.backoffBaseMs ?? 1000;
  const maxRetries = opts.maxRetries ?? 5;
  const timeout = opts.requestTimeoutMs ?? 60_000;
  const stats: SourceStats = { requests: 0, rateLimited: 0, retries: 0 };
  let last = 0;

  async function callTool(name: string, args: Record<string, unknown>, timeoutMs = timeout): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      // One process per run (P0-PLAN §5): once it exits, retrying cannot help.
      if (closed) throw new SourceClosedError();
      const wait = last + spacing - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      last = Date.now();
      stats.requests++;
      let res;
      try {
        res = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
      } catch (e) {
        if (closed) throw new SourceClosedError();
        if (attempt < maxRetries) {
          stats.retries++;
          await new Promise((r) => setTimeout(r, base * 2 ** attempt));
          continue;
        }
        throw new SourceError(`Plaud MCP call failed (${(e as Error).name})`, "mcp_transport");
      }
      const text = ((res.content as { type: string; text?: string }[]) ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join("\n");
      if (!res.isError) return text;
      const kind = classifyToolError(text);
      if (kind === "auth") throw new AuthError(LOGIN_HINT);
      if (kind === "rate") stats.rateLimited++;
      if ((kind === "rate" || kind === "retry") && attempt < maxRetries) {
        stats.retries++;
        await new Promise((r) => setTimeout(r, base * 2 ** attempt));
        continue;
      }
      // The package refused a linked-content host (our allowlist): surface the
      // hostname so the owner can add it deliberately, like audio hosts.
      const refused = /host not in allowlist:\s*([a-z0-9.-]+)/i.exec(text);
      if (refused) throw new SourceError(`Plaud MCP ${name}: linked content host not allowed`, "link_host_not_allowed", refused[1]!.toLowerCase());
      throw new SourceError(`Plaud MCP ${name} failed`, kind === "rate" ? "rate_limited" : kind === "retry" ? "upstream" : "tool_error");
    }
  }

  function data(text: string): unknown {
    const inner = unwrapUntrusted(text);
    if (inner === null) throw new SourceError("unexpected (unwrapped) MCP response", "schema");
    try {
      return JSON.parse(inner);
    } catch {
      throw new SourceError("MCP response was not JSON", "schema");
    }
  }

  async function block(id: string, name: TranscriptBlockName): Promise<TranscriptBlock> {
    const items: unknown[] = [];
    const done = (): TranscriptBlock => ({ block: name, items: stripSecrets(items) as unknown[], status: items.length ? "items" : "empty" });
    let cursor: string | undefined;
    let advertised: number | undefined;
    for (let guard = 0; guard < 10_000; guard++) {
      const args: Record<string, unknown> = { file_id: id, block: name, limit: 500 };
      if (cursor) args.cursor = cursor;
      const text = await callTool("get_transcript", args);
      const inner = unwrapUntrusted(text);
      // Once a page has promised more (next_cursor), anything but another
      // valid page means the transcript is INCOMPLETE: a failed fetch, never a
      // shorter transcript (Codex review of a76bb6a, F2). The caller keeps the
      // artifact pending and the other artifacts are still saved.
      const incomplete = () => new SourceError("transcript pagination ended before the last page", "incomplete_pagination");
      if (inner === null) {
        if (cursor) throw incomplete();
        // Plain-text status lines from the package: "…but it is empty…" is a
        // final answer; "not available" / "no content … yet" mean pending.
        return { block: name, items, status: /\bis empty\b/i.test(text) ? "empty" : "unavailable" };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(inner);
      } catch {
        if (cursor) throw incomplete();
        if (inner.trim()) items.push(inner); // a non-JSON block body is one item
        return done();
      }
      if (Array.isArray(parsed) && !cursor) return { block: name, items, status: "unavailable" }; // empty source_list
      if (cursor || isPageShaped(parsed)) {
        const page = TranscriptPage.safeParse(parsed);
        if (!page.success) throw incomplete(); // an invalid first page or ANY invalid continuation: retry later
        const got = page.data.segments ?? page.data.marks ?? [];
        // Cross-page consistency (Codex review of 7c26e4b, F2): each page must
        // start where the last ended, report what it returned, and keep the
        // total it first advertised; the last page must reach that total.
        // Anything else is a truncated or shifting transcript: a failed fetch.
        const { total, offset, returned } = page.data;
        if (offset !== items.length || returned !== got.length) throw incomplete();
        if (advertised === undefined) advertised = total;
        else if (total !== advertised) throw incomplete();
        items.push(...got);
        if (items.length > advertised) throw incomplete();
        if (page.data.next_cursor === null) {
          if (items.length !== advertised) throw incomplete();
          return done();
        }
        if (page.data.next_cursor === cursor) throw incomplete(); // a cursor that does not advance
        cursor = page.data.next_cursor;
        continue;
      }
      if (cursor) throw incomplete();
      // A non-list JSON block (e.g. an outline object) is one item.
      if (parsed !== null && parsed !== "") items.push(parsed);
      return done();
    }
    throw new SourceError("transcript paging did not terminate", "schema");
  }

  return {
    name: "plaud-mcp",
    callTool,
    /** The MCP child's process id (tests kill it to prove the run stops). */
    pid: () => transport.pid,
    async list(window, page) {
      const text = await callTool("list_files", {
        page: page.page,
        page_size: Math.max(10, page.pageSize),
        date_from: window.from,
        date_to: window.to,
      });
      const r = ListResult.safeParse(data(text));
      if (!r.success) throw new SourceError("list_files response did not match the expected shape", "schema");
      return r.data.data.map(toSummary);
    },
    async detail(id) {
      const issuedAt = new Date().toISOString();
      const r = FileResult.safeParse(data(await callTool("get_file", { file_id: id })));
      if (!r.success) throw new SourceError("get_file response did not match the expected shape", "schema");
      return {
        ...toSummary(r.data),
        audioUrl: r.data.presigned_url ?? null,
        audioUrlIssuedAt: issuedAt,
        rawDetail: stripSecrets(r.data),
      };
    },
    async text(id, want): Promise<PlaudText> {
      // Each block and the note is fetched on its own: one failing (e.g. a
      // note whose linked content will not load) must not discard the others
      // (private re-review of 26b65cb, finding 2). Auth failures and a dead
      // process still abort.
      const errorClassOf = (e: unknown) => (e as { errorClass?: string }).errorClass ?? "text_error";
      const blockedHosts: string[] = [];
      const noteHost = (e: unknown) => {
        const h = (e as { host?: string | null }).host;
        if (h && !blockedHosts.includes(h)) blockedHosts.push(h);
      };
      const transcript: TranscriptBlock[] = [];
      const blocks = want?.blocks ?? (["transaction", "transaction_polish", "outline", "mark_memo"] as const);
      for (const b of blocks) {
        try {
          transcript.push(await block(id, b));
        } catch (e) {
          if (e instanceof AuthError || e instanceof SourceClosedError) throw e;
          noteHost(e);
          transcript.push({ block: b, items: [], status: "error", errorClass: errorClassOf(e) });
        }
      }
      if (want && !want.note) return { transcript, note: null, blockedHosts };
      let noteText: string;
      try {
        noteText = await callTool("get_note", { file_id: id });
      } catch (e) {
        if (e instanceof AuthError || e instanceof SourceClosedError) throw e;
        noteHost(e);
        return { transcript, note: null, noteError: errorClassOf(e), blockedHosts };
      }
      const inner = unwrapUntrusted(noteText);
      let note: unknown[] | null = null;
      if (inner !== null) {
        try {
          const parsed = JSON.parse(inner);
          note = stripSecrets(Array.isArray(parsed) ? parsed : [parsed]) as unknown[];
        } catch {
          note = inner.trim() ? [inner] : null;
        }
      }
      // The package reports a note whose linked body failed to load as a
      // SUCCESSFUL response carrying `data_content_error`. That is a failed
      // fetch, not an answer: retry the whole note later, never count it as a
      // check (Codex review of 3a7406e, finding 1).
      const failed = note?.find((n) => n !== null && typeof n === "object" && "data_content_error" in (n as object)) as
        | { data_content_error?: unknown }
        | undefined;
      if (failed) {
        const refused = /host not in allowlist:\s*([a-z0-9.-]+)/i.exec(String(failed.data_content_error ?? ""));
        if (refused) {
          noteHost({ host: refused[1]!.toLowerCase() });
          return { transcript, note: null, noteError: "link_host_not_allowed", blockedHosts };
        }
        return { transcript, note: null, noteError: "note_content_error", blockedHosts };
      }
      return { transcript, note, blockedHosts };
    },
    async health() {
      try {
        await callTool("get_current_user", {});
        return { ok: true, note: "authenticated" };
      } catch (e) {
        if (e instanceof AuthError) return { ok: false, note: e.message };
        return { ok: false, note: `could not reach Plaud (${(e as SourceError).errorClass ?? "error"})` };
      }
    },
    stats: () => ({ ...stats }),
    async close() {
      await client.close().catch(() => {});
    },
  };
}
