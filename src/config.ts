import { loadEnvFile, unwrapValue } from "./env.js";
import { hostnameOf } from "./hostname.js";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { defaultStateDir } from "./archive/layout.js";
import { z } from "zod";

/**
 * Central config. All reverse-engineered endpoint paths live here so a Plaud API
 * change is a one-file fix. Fill the paths per docs/ENDPOINTS.md.
 *
 * Split in two on purpose:
 *   - `config`          non-secret settings, always available
 *   - `requireApiConfig()`  credentials, demanded only by code that calls Plaud
 *
 * That split is what lets `npm run scan:har` work before you have a token, which
 * is exactly when you need it.
 *
 * Every setting comes from the environment (see .env.example). Nothing secret is
 * ever hardcoded here — this file is public.
 */

// Before anything reads process.env: real env vars still win over the file.
loadEnvFile();

const SettingsSchema = z.object({
  PLAUD_ALLOWED_HOSTS: z
    .string()
    .optional()
    // resource.plaud.ai serves thumbnails; the S3 bucket is where share audio is
    // presigned from (observed 2026-09-14). Override via .env if Plaud moves.
    .default(
      "web.plaud.ai,api.plaud.ai,resource.plaud.ai," +
        // share audio is served from one bucket host and uploaded to another
        "plaud-bucket.s3.us-west-2.amazonaws.com,plaud-bucket.s3-accelerate.amazonaws.com," +
        // presigned audio from the MCP's get_file on Plaud 4.0 (observed live 2026-12-09)
        "prod-plaud-content-storage.s3-accelerate.amazonaws.com",
    ),
  PLAUD_SHARE_API_BASE: z.string().url().optional().default("https://api.plaud.ai"),
  PLAUD_DATA_DIR: z.string().optional().default("./data"),
  PLAUD_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional().default(30_000),
  PLAUD_REDACT_SAMPLES: z.string().optional().default("true"),
  PLAUD_ALLOW_WRITE_TEST: z.string().optional().default("false"),
  // Local web UI (S4). Loopback by default and meant to stay that way — this UI
  // can trigger uploads to your Plaud, so it must not be reachable off the box.
  PLAUDPORT_HOST: z.string().optional().default("127.0.0.1"),
  PLAUDPORT_PORT: z.coerce.number().int().min(1).max(65535).optional().default(4317),
});

/**
 * v2 pipeline settings (PRD-PIPELINE §13 defaults, P0-PLAN T1). Parsed by a pure
 * function so tests can feed it any environment without re-importing this file.
 * Every number here is a default to validate, not a decision — see §13.
 */
export const PLAUD_MCP_PINNED_VERSION = "0.3.14";

const intIn = (min: number, max: number, dflt: number) =>
  z.coerce.number().int().min(min).max(max).optional().default(dflt);

export const PipelineSchema = z.object({
  PLAUDPORT_ARCHIVE_ROOT: z.string().min(1).optional().default("./data/archive"),
  PLAUDPORT_STATE_DIR: z.string().optional().default(""),
  PLAUDPORT_PULL_OVERLAP_DAYS: intIn(1, 365, 14),
  PLAUDPORT_PLAUD_TEXT_TIMEOUT_DAYS: intIn(1, 365, 7),
  PLAUDPORT_RETRY_REPORT_AFTER: intIn(1, 1000, 3),
  PLAUDPORT_TEXT_CHECKS_PER_RUN: intIn(1, 100_000, 200),
  PLAUDPORT_REVISION_HISTORY: intIn(1, 100, 3),
  PLAUDPORT_BACKUP_HINT: z.string().optional().default(""),
  PLAUD_MCP_PACKAGE_VERSION: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/, "PLAUD_MCP_PACKAGE_VERSION must be an exact version like 0.3.14 (no ranges)")
    .optional()
    .default(PLAUD_MCP_PINNED_VERSION),
  PLAUDPORT_MCP_DIR: z.string().optional().default(""),
  PLAUDPORT_MCP_ENTRY: z.string().optional().default(""),
  PLAUDPORT_DEBUG_URL_AGE_HOURS: z.coerce.number().min(0).max(1000).optional(),
});

export interface PipelineConfig {
  archiveRoot: string;
  /**
   * Local state: ledger, writer lock, run reports, gate scratch. Equals
   * `<archiveRoot>/.plaudport` unless `PLAUDPORT_STATE_DIR` is set (split mode).
   */
  stateDir: string;
  /** True when `PLAUDPORT_STATE_DIR` puts local state outside the archive. */
  splitState: boolean;
  overlapDays: number;
  textTimeoutDays: number;
  retryReportAfter: number;
  textChecksPerRun: number;
  revisionHistory: number;
  backupHint: string;
  mcpVersion: string;
  /** Where `doctor --install-mcp` pin-installs @plaud-ai/mcp (P0-D1). */
  mcpDir: string;
  /** Explicit entry script for the MCP server; empty = resolve from mcpDir. */
  mcpEntry: string;
  /** Test/gate knob (G3a): pretend every presigned URL is this many hours old. */
  debugUrlAgeHours: number | null;
}

/** Default managed install location for the pinned MCP package. */
export function defaultMcpDir(platform: NodeJS.Platform = process.platform, home = homedir()): string {
  return platform === "darwin"
    ? join(home, "Library", "Application Support", "PlaudPort", "mcp")
    : join(home, ".local", "share", "plaudport", "mcp");
}

/** `~` or `~/…` → the home directory; anything else unchanged. */
export function expandHome(p: string, home = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/** True when `child` is `parent` or lies inside it. */
function within(parent: string, child: string): boolean {
  const r = relative(resolve(parent), resolve(child));
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

export function parsePipelineSettings(
  env: Record<string, string | undefined>,
  home = homedir(),
): { ok: true; config: PipelineConfig } | { ok: false; errors: string[] } {
  const r = PipelineSchema.safeParse(env);
  if (!r.success) return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  const d = r.data;
  const archiveRoot = expandHome(d.PLAUDPORT_ARCHIVE_ROOT.trim(), home);
  const rawState = d.PLAUDPORT_STATE_DIR.trim();
  let stateDir = defaultStateDir(archiveRoot);
  if (rawState) {
    const s = expandHome(rawState, home);
    if (!isAbsolute(s)) return { ok: false, errors: ["PLAUDPORT_STATE_DIR: must be an absolute path (or start with ~/)"] };
    if (within(archiveRoot, s)) {
      return { ok: false, errors: ["PLAUDPORT_STATE_DIR: must be outside PLAUDPORT_ARCHIVE_ROOT (leave it unset to keep state inside the archive)"] };
    }
    if (within(s, archiveRoot)) return { ok: false, errors: ["PLAUDPORT_STATE_DIR: must not contain PLAUDPORT_ARCHIVE_ROOT"] };
    stateDir = resolve(s);
  }
  return {
    ok: true,
    config: {
      archiveRoot,
      stateDir,
      splitState: rawState !== "",
      overlapDays: d.PLAUDPORT_PULL_OVERLAP_DAYS,
      textTimeoutDays: d.PLAUDPORT_PLAUD_TEXT_TIMEOUT_DAYS,
      retryReportAfter: d.PLAUDPORT_RETRY_REPORT_AFTER,
      textChecksPerRun: d.PLAUDPORT_TEXT_CHECKS_PER_RUN,
      revisionHistory: d.PLAUDPORT_REVISION_HISTORY,
      backupHint: d.PLAUDPORT_BACKUP_HINT.trim(),
      mcpVersion: d.PLAUD_MCP_PACKAGE_VERSION,
      mcpDir: d.PLAUDPORT_MCP_DIR.trim() || defaultMcpDir(),
      mcpEntry: d.PLAUDPORT_MCP_ENTRY.trim(),
      debugUrlAgeHours: d.PLAUDPORT_DEBUG_URL_AGE_HOURS ?? null,
    },
  };
}

/** Pipeline config for CLI entry points: exits with a readable error if invalid. */
export function requirePipelineConfig(env: Record<string, string | undefined> = process.env): PipelineConfig {
  const r = parsePipelineSettings(env);
  if (!r.ok) {
    console.error("Config error:\n" + r.errors.map((e) => ` - ${e}`).join("\n"));
    process.exit(1);
  }
  return r.config;
}

const settings = SettingsSchema.safeParse(process.env);
if (!settings.success) {
  console.error("Config error:\n" + settings.error.issues.map((i) => ` - ${i.message}`).join("\n"));
  process.exit(1);
}

const allowedHosts = settings.data.PLAUD_ALLOWED_HOSTS.split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

if (allowedHosts.length === 0) {
  console.error("PLAUD_ALLOWED_HOSTS must list at least one host (SSRF guard).");
  process.exit(1);
}

export { hostnameOf };

export function isAllowedHost(host: string): boolean {
  const h = hostnameOf(host);
  return allowedHosts.some((a) => {
    const allowed = hostnameOf(a);
    return h === allowed || h.endsWith("." + allowed);
  });
}

export const config = {
  allowedHosts,
  // Base for the public share API. Overridable so the self-test can point at a
  // local stand-in, and so a Plaud move is a config change rather than a patch.
  shareApiBase: settings.data.PLAUD_SHARE_API_BASE.replace(/\/+$/, ""),
  dataDir: settings.data.PLAUD_DATA_DIR,
  requestTimeoutMs: settings.data.PLAUD_REQUEST_TIMEOUT_MS,
  redactSamples: settings.data.PLAUD_REDACT_SAMPLES !== "false",
  allowWriteTest: settings.data.PLAUD_ALLOW_WRITE_TEST === "true",
  webHost: settings.data.PLAUDPORT_HOST,
  webPort: settings.data.PLAUDPORT_PORT,

  /**
   * TODO(M0): replace with the real paths captured from DevTools.
   * `npm run scan:har -- <file.har>` proposes these for you.
   * Leave as null for anything you haven't mapped yet; the spike will skip it.
   */
  endpoints: {
    me: "/me" as string | null,
    workspaces: null as string | null,
    // Use {workspaceId} as a placeholder token the client will substitute.
    recordings: null as string | null, // e.g. "/workspaces/{workspaceId}/recordings"
    recordingDetail: null as string | null, // e.g. "/recordings/{id}"
    transcript: null as string | null, // e.g. "/recordings/{id}/transcript"
    summary: null as string | null, // e.g. "/recordings/{id}/summary"
    audioDownload: null as string | null, // e.g. "/recordings/{id}/audio"
    importAudio: null as string | null, // POST — M0 write test
    writeDerived: null as string | null, // POST/PUT — M0 write test
    regenerate: null as string | null, // POST — optional
  },
} as const;

/**
 * The `x-pld-user` header value, which authenticates writes to your own Plaud
 * workspace. Demanded only by code that uploads, so every read-only tool keeps
 * working without it. Full account access — keep it in .env, never in the repo.
 */
let cachedUserToken: string | null = null;

/**
 * The `x-device-id` the Plaud web app sends. It is STABLE per browser session,
 * and a session token may well be bound to it — so a fresh random id on every
 * request is a good way to look like a different device each time. Configurable
 * via PLAUD_DEVICE_ID; otherwise one value is generated per process, never per
 * request.
 */
let deviceId: string | null = null;

export function getDeviceId(): string {
  if (deviceId) return deviceId;
  const configured = unwrapValue(process.env.PLAUD_DEVICE_ID ?? "");
  deviceId = configured || randomBytes(8).toString("hex");
  return deviceId;
}

/**
 * Drop the memoized user token (and adopt a newly-configured device id) so the
 * next request re-reads them from the environment. The web UI calls this when it
 * reloads credentials mid-run: otherwise a refreshed Authorization header would
 * ride alongside a stale `x-pld-user` / `x-device-id` from before the refresh.
 * A generated device id is kept as-is — only an explicitly configured one is
 * adopted — so this never silently changes the device identity on each reload.
 */
export function refreshCachedCredentials(): void {
  cachedUserToken = null;
  const configured = unwrapValue(process.env.PLAUD_DEVICE_ID ?? "");
  if (configured) deviceId = configured;
}

export function requireUserToken(): string {
  if (cachedUserToken) return cachedUserToken;
  const token = unwrapValue(process.env.PLAUD_USER_TOKEN ?? "");
  if (token.length < 10) {
    console.error(
      "PLAUD_USER_TOKEN is not set.\n" +
        "It is the `x-pld-user` header the Plaud web app sends when you are signed in.\n" +
        "See docs/UPLOAD-API.md for how to capture it, then put it in .env (which is gitignored).",
    );
    process.exit(1);
  }
  cachedUserToken = token;
  return token;
}

const CredentialsSchema = z.object({
  PLAUD_API_BASE: z.string().url("Set PLAUD_API_BASE in .env (see docs/ENDPOINTS.md)"),
  PLAUD_TOKEN: z.string().min(10, "Set PLAUD_TOKEN in .env"),
  PLAUD_EXTRA_HEADERS: z.string().optional().default(""),
});

export interface ApiConfig {
  apiBase: string;
  token: string;
  extraHeaders: Record<string, string>;
}

let cached: ApiConfig | null = null;

/** Credentials for talking to Plaud. Exits with a readable error if unusable. */
export function requireApiConfig(): ApiConfig {
  if (cached) return cached;

  const parsed = CredentialsSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error("Config error:\n" + parsed.error.issues.map((i) => ` - ${i.message}`).join("\n"));
    process.exit(1);
  }

  let extraHeaders: Record<string, string> = {};
  if (parsed.data.PLAUD_EXTRA_HEADERS.trim()) {
    try {
      extraHeaders = JSON.parse(parsed.data.PLAUD_EXTRA_HEADERS);
    } catch {
      console.error("PLAUD_EXTRA_HEADERS must be valid JSON, e.g. {\"x-workspace-id\":\"...\"}");
      process.exit(1);
    }
  }

  const apiBase = parsed.data.PLAUD_API_BASE.replace(/\/+$/, "");
  const apiHost = new URL(apiBase).host;
  if (!isAllowedHost(apiHost)) {
    console.error(
      `PLAUD_API_BASE host (${apiHost.toLowerCase()}) is not in PLAUD_ALLOWED_HOSTS (${allowedHosts.join(", ")}).\n` +
        "Add it deliberately if it is the real Plaud host; the allowlist exists to stop typos and redirects.",
    );
    process.exit(1);
  }

  cached = { apiBase, token: parsed.data.PLAUD_TOKEN, extraHeaders };
  return cached;
}
