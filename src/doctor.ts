import { existsSync, readFileSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { PipelineConfig } from "./config.js";
import { describeGap, readTokenExpiry } from "./jwt.js";
import { inspectClaim, probeArchiveLock, probeLock, writerId, type LockInfo, type WriterClaim } from "./archive/lock.js";
import { archiveEntryErrors, maybeSynced, readBinding, resolveReal, stateEntryErrors, statePathErrors } from "./archive/statePaths.js";

export { maybeSynced };
import { installedVersion, resolveEntry } from "./sources/plaudMcp.js";

/**
 * `plaudport doctor`, P0 subset (PRD FR21; P0-PLAN T10, P0-D1/D2, W1, W2, R7).
 * Pure over an injected environment so every branch is unit-tested. Prints
 * dates and versions, never a token value.
 */

export type Status = "ok" | "warn" | "fail";
export interface Check {
  name: string;
  status: Status;
  detail: string;
}

export interface DoctorEnv {
  nodeVersion: string;
  platform: NodeJS.Platform;
  cfg: PipelineConfig;
  home: string;
  now: Date;
  nativeSqliteOk: () => boolean;
  installedMcpVersion: (dir: string) => string | null;
  mcpEntry: (dir: string, explicit: string) => string | null;
  readFile: (path: string) => string | null;
  freeBytes: (path: string) => number | null;
  probeLock: (root: string, stateDir: string) => { held: boolean; info: LockInfo | null; leftoverFile: boolean };
  /** Only the per-archive local lock (never a file inside the archive). */
  probeArchiveLock: (root: string) => boolean;
  /** The archive's writer claim, "unreadable", or null. */
  readClaim: (root: string) => WriterClaim | "unreadable" | null;
  writerId: (stateDir: string) => string;
  /** Problems with the split-layout state dir, judged on resolved paths (incl. its entries). */
  statePathErrors: (root: string, stateDir: string, home: string) => string[];
  /** Problems with the ledger/lock/reports/gate entries inside a state dir (either layout). */
  stateEntryErrors: (root: string, stateDir: string, home: string) => string[];
  /** Symlinked archive state files (writer.json, discovery.json and their .tmp names). */
  archiveEntryErrors: (root: string) => string[];
  /** Which archive the state dir serves: matches, other, unreadable, or none yet. */
  binding: (root: string, stateDir: string) => "matches" | "other" | "unreadable" | "none";
}

/** `nativeSqliteOk` is passed in so this module never loads the native addon itself. */
export function defaultDoctorEnv(cfg: PipelineConfig, nativeSqliteOk: () => boolean): DoctorEnv {
  return {
    nodeVersion: process.versions.node,
    platform: process.platform,
    cfg,
    home: homedir(),
    now: new Date(),
    nativeSqliteOk,
    installedMcpVersion: installedVersion,
    mcpEntry: resolveEntry,
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    freeBytes: (p) => {
      let dir = resolve(p);
      while (!existsSync(dir) && dir !== resolve(dir, "..")) dir = resolve(dir, "..");
      try {
        const s = statfsSync(dir);
        return s.bavail * s.bsize;
      } catch {
        return null;
      }
    },
    probeLock: (root, stateDir) => (existsSync(stateDir) ? probeLock(root, stateDir) : { held: false, info: null, leftoverFile: false }),
    probeArchiveLock: (root) => probeArchiveLock(root),
    readClaim: (root) => (existsSync(root) ? inspectClaim(root) : null),
    writerId: (stateDir) => writerId(stateDir),
    statePathErrors: (root, stateDir, home) => statePathErrors(root, stateDir, home),
    stateEntryErrors: (root, stateDir, home) => stateEntryErrors(root, stateDir, home),
    archiveEntryErrors: (root) => archiveEntryErrors(root),
    binding: (root, stateDir) => {
      const b = readBinding(stateDir);
      if (b === null) return "none";
      if (b === "unreadable") return "unreadable";
      return b.archiveRoot === resolveReal(root) ? "matches" : "other";
    },
  };
}

/** Is a path on the boot volume? (macOS: anything not under /Volumes/.) */
export function onBootVolume(path: string, platform: NodeJS.Platform): boolean {
  const p = resolve(path);
  if (platform === "darwin") return !p.startsWith("/Volumes/");
  return !/^\/(Volumes|mnt|media)\//.test(p);
}

export function runDoctor(env: DoctorEnv): { checks: Check[]; ok: boolean } {
  const checks: Check[] = [];
  const add = (name: string, status: Status, detail: string) => checks.push({ name, status, detail });
  const { cfg } = env;

  const major = Number(env.nodeVersion.split(".")[0]);
  add("Node", major >= 20 ? "ok" : "fail", major >= 20 ? `v${env.nodeVersion}` : `v${env.nodeVersion} — PlaudPort needs Node 20 or newer`);

  add(
    "SQLite (better-sqlite3)",
    env.nativeSqliteOk() ? "ok" : "fail",
    env.nativeSqliteOk() ? "native module loads" : "native module did not load — run `npm rebuild better-sqlite3` (or reinstall) under this Node",
  );

  // Archive root (FR14a)
  const root = resolve(cfg.archiveRoot);
  const boot = onBootVolume(root, env.platform);
  if (boot && !cfg.backupHint) {
    add("Archive root", "warn", `${root} is on the boot volume and no backup is configured — set PLAUDPORT_BACKUP_HINT once you have one (FR14a)`);
  } else {
    add("Archive root", "ok", `${root}${cfg.backupHint ? " · backup noted" : ""}`);
  }
  const free = env.freeBytes(root);
  if (free === null) add("Disk space", "warn", "could not read free space at the archive root");
  else {
    const gb = free / 1e9;
    add("Disk space", gb < 5 ? "warn" : "ok", `${gb.toFixed(1)} GB free (audio measured at ~55 MB per recorded hour; \`pull --all --dry-run\` estimates what is left)`);
  }

  // Pinned MCP package (P0-D1, W1)
  if (cfg.mcpEntry) {
    const e = env.mcpEntry(cfg.mcpDir, cfg.mcpEntry);
    add("Plaud MCP", e ? "ok" : "fail", e ? "explicit PLAUDPORT_MCP_ENTRY in use" : "PLAUDPORT_MCP_ENTRY points at a file that does not exist");
  } else {
    const v = env.installedMcpVersion(cfg.mcpDir);
    if (!v) add("Plaud MCP", "fail", `@plaud-ai/mcp is not installed — run \`plaudport doctor --install-mcp\` (pins ${cfg.mcpVersion})`);
    else if (v !== cfg.mcpVersion)
      add("Plaud MCP", "warn", `installed ${v}, pinned ${cfg.mcpVersion} — run \`plaudport doctor --install-mcp\` to re-pin`);
    else if (!env.mcpEntry(cfg.mcpDir, "")) add("Plaud MCP", "fail", `installed ${v} but its entry script is missing — reinstall with --install-mcp`);
    else add("Plaud MCP", "ok", `@plaud-ai/mcp ${v} (pinned)`);
  }

  // Plaud login (P0-D2): read expiry fields only; never print a token.
  const tokenPath = join(env.home, ".plaud", "tokens-mcp.json");
  const raw = env.readFile(tokenPath);
  if (raw === null) {
    add("Plaud login", "fail", "not logged in — run `plaudport login` (opens Plaud's sign-in in your browser)");
  } else {
    let t: { expires_at?: number; refresh_token?: string } = {};
    try {
      t = JSON.parse(raw);
    } catch {
      /* unreadable */
    }
    const refresh = t.refresh_token ? readTokenExpiry(t.refresh_token, env.now.getTime()) : null;
    const accessLeft = typeof t.expires_at === "number" ? t.expires_at - env.now.getTime() : null;
    if (!t.refresh_token) {
      add("Plaud login", accessLeft !== null && accessLeft > 0 ? "warn" : "fail", "saved login has no refresh token — run `plaudport login` again");
    } else if (refresh?.expired) {
      add("Plaud login", "fail", `the saved refresh token expired ${refresh.relative} — run \`plaudport login\``);
    } else {
      const acc = accessLeft === null ? "" : accessLeft > 0 ? `access ${describeGap(accessLeft)}` : "access expired (refreshes automatically)";
      add("Plaud login", "ok", [acc, refresh ? `refresh token valid until ${refresh.expiresAt.toISOString().slice(0, 10)}` : "refresh token present"].filter(Boolean).join(" · "));
    }
  }

  // Archive lock (R7): surfaced, never broken.
  // Local state: ledger, lock, reports, gate scratch (PLAUDPORT_STATE_DIR),
  // judged on resolved paths (symlinks) — Codex review of 03102c6, F2.
  const claim = env.readClaim(root);
  let stateUnsafe = false; // then doctor must not open any lock file in the state dir either
  if (cfg.splitState) {
    const errs = [...env.archiveEntryErrors(root), ...env.statePathErrors(root, cfg.stateDir, env.home)];
    stateUnsafe = errs.length > 0;
    const bound = env.binding(root, cfg.stateDir);
    if (errs.length) add("Local state", "fail", `${cfg.stateDir}: ${errs.join("; ")}`);
    else if (bound === "other") add("Local state", "fail", `${cfg.stateDir} already serves a different archive — use one state dir per archive`);
    else if (bound === "unreadable") add("Local state", "fail", `${cfg.stateDir}: its archive binding (archive.json) cannot be read`);
    else add("Local state", "ok", `${cfg.stateDir} (ledger, lock, reports; outside the archive)`);
    if (!claim) add("Archive writer", "ok", "unclaimed — the next pull claims it for this Mac");
    else if (claim === "unreadable") add("Archive writer", "fail", "the archive's writer claim cannot be read — no PlaudPort may write it until `plaudport doctor --claim-archive`");
    else if (claim.writerId === env.writerId(cfg.stateDir)) add("Archive writer", "ok", `this Mac (claimed ${claim.claimedAt})`);
    else
      add(
        "Archive writer",
        "fail",
        `claimed by another writer (host ${claim.host}, since ${claim.claimedAt}); only one writer may use the archive. If it is retired, run \`plaudport doctor --claim-archive\``,
      );
  } else {
    const entryErrs = [...env.archiveEntryErrors(root), ...(maybeSynced(root, env.home) ? [] : env.stateEntryErrors(root, cfg.stateDir, env.home))];
    stateUnsafe = entryErrs.length > 0;
    if (entryErrs.length) {
      add("Local state", "fail", `${join(root, ".plaudport")}: ${entryErrs.join("; ")}`);
    } else if (maybeSynced(root, env.home)) {
      add("Local state", "fail", `the archive may be synced (${root}) and PLAUDPORT_STATE_DIR is unset — pull, index rebuild and the gate refuse to write the ledger, lock and reports into it; set PLAUDPORT_STATE_DIR to an unsynced local directory`);
    } else {
      add("Local state", "ok", `inside the archive (${join(root, ".plaudport")})`);
    }
    if (claim) {
      add(
        "Archive writer",
        "fail",
        claim === "unreadable"
          ? "the archive's writer claim cannot be read — no PlaudPort may write it"
          : `claimed by a writer with its state outside the archive (host ${claim.host}); this command has no PLAUDPORT_STATE_DIR and would be refused`,
      );
    }
  }

  // A legacy setup on a claimed or maybe-synced archive is refused by every
  // command; doctor must not open the in-archive lock either (no sidecar files
  // in the synced tree), so it probes only the per-archive local lock.
  const avoidArchive = stateUnsafe || (!cfg.splitState && (claim !== null || maybeSynced(root, env.home)));
  const lk = avoidArchive ? { held: env.probeArchiveLock(root), info: null, leftoverFile: false } : env.probeLock(root, cfg.stateDir);
  if (lk.held) {
    const who = lk.info ? `pid ${lk.info.pid} on ${lk.info.host}, since ${lk.info.startedAt}` : "another process";
    add("Archive lock", "warn", `held by ${who} — a pull is running (or wedged). It is never force-broken; the OS frees it when that process exits`);
  } else {
    add("Archive lock", "ok", lk.leftoverFile ? "free (a leftover lock file from an earlier run is harmless)" : "free");
  }

  return { checks, ok: checks.every((c) => c.status !== "fail") };
}

export function renderDoctor(r: { checks: Check[]; ok: boolean }): string {
  const mark = { ok: "✓", warn: "!", fail: "✗" } as const;
  const w = Math.max(...r.checks.map((c) => c.name.length));
  return [
    ...r.checks.map((c) => `  ${mark[c.status]} ${c.name.padEnd(w)}  ${c.detail}`),
    "",
    r.ok ? "Ready to pull." : "Fix the ✗ items above, then run `plaudport doctor` again.",
  ].join("\n");
}
