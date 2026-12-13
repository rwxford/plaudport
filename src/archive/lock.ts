import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { ensureDirDurable, fsyncDir, writeFileAtomic } from "./fsx.js";
import { archiveStateDir, defaultStateDir, lockDbPath, lockInfoPath } from "./layout.js";
import { assertStatePaths, checkBinding, isSplit } from "./statePaths.js";

export { isSplit };

/**
 * The single-writer archive lock (P0-D8; PRD FR14b).
 *
 * An OS-held exclusive advisory lock: we hold `BEGIN EXCLUSIVE` on a dedicated
 * `.plaudport/lock.sqlite` for the whole run. SQLite takes that with POSIX
 * `fcntl` locks, which the KERNEL keeps while the process is merely suspended
 * and releases on exit (clean, crash or kill). So there is never a moment when
 * two processes both hold it, and nothing in user space decides liveness — no
 * lease, no age, no takeover.
 *
 * Acquire is non-blocking: a contender gets `null` (the CLI exits 3, "archive
 * busy"). The `.plaudport/lock` JSON file is informational only (pid, host,
 * start time, for doctor/report) and is never used to infer staleness; a
 * leftover one after a crash is harmless.
 *
 * POSIX-lock footgun: closing ANY fd on a file drops every lock the process
 * holds on it. SQLite guards its own connections against this; we additionally
 * never open lock.sqlite outside this module.
 */

export interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
}

/**
 * Strong references to every held lock. Without this, a caller that drops its
 * ArchiveLock reference lets the GC finalize the better-sqlite3 connection,
 * which closes the fd and makes the OS release the lock while the process still
 * believes it holds it (reproduced; found by the Codex re-review of 51db58e).
 * A lock now lives until release() or process exit, whatever the caller keeps.
 */
const HELD = new Set<ArchiveLock>();

export class ArchiveLock {
  private constructor(
    private db: Database.Database | null,
    readonly root: string,
    readonly info: LockInfo,
  ) {}

  /**
   * Try once; `null` if another live process holds the lock. `stateDir` is
   * where the lock lives (default: inside the archive, the legacy layout).
   * With a separate state dir the lock only excludes writers that share that
   * dir, so the archive also carries a writer claim (see `claimArchive`); a
   * claim by a different writer throws `ArchiveClaimedError`.
   */
  static tryAcquire(
    root: string,
    now: Date = new Date(),
    stateDir: string = defaultStateDir(root),
    /** Internal: `claimArchive` takes the claim instead of checking it. */
    takeClaim = false,
  ): ArchiveLock | null {
    const split = isSplit(root, stateDir);
    // Resolved-path checks BEFORE anything is created (Codex review of 03102c6, F2).
    if (split) assertStatePaths(root, stateDir);
    // A claimed archive is written only by its claimant: refuse before creating
    // a lock file anywhere (F1 — a legacy-mode command must not slip past it).
    if (!takeClaim) refuseUnlessMine(readClaimState(root), split, stateDir);
    ensureDirDurable(stateDir);
    let db: Database.Database | null = null;
    try {
      db = new Database(lockDbPath(root, stateDir), { timeout: 0 });
      db.exec("BEGIN EXCLUSIVE");
    } catch (e) {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      if (isBusy(e)) return null;
      throw e;
    }
    const info: LockInfo = { pid: process.pid, host: hostname(), startedAt: now.toISOString() };
    try {
      writeFileSync(lockInfoPath(root, stateDir), JSON.stringify(info) + "\n", { mode: 0o600 });
    } catch {
      /* informational only */
    }
    const lock = new ArchiveLock(db, root, info);
    HELD.add(lock);
    try {
      if (split) {
        checkBinding(root, stateDir, { create: true }); // one archive per state dir (F3)
        if (takeClaim) replaceClaim(root, stateDir, now);
        else {
          const st = readClaimState(root);
          // First claim: created atomically, never replacing one that appeared meanwhile.
          if (st.kind === "none") {
            TEST_HOOKS.beforeFirstClaim?.();
            if (!createClaimExclusive(root, stateDir, now)) refuseUnlessMine(readClaimState(root), split, stateDir);
          } else refuseUnlessMine(st, split, stateDir);
        }
        // A legacy-layout writer (lock inside the archive) may already be running.
        if (legacyLockHeld(root)) {
          lock.release();
          return null;
        }
      } else {
        // Legacy layout: a claim that appeared while we took the lock still wins.
        refuseUnlessMine(readClaimState(root), split, stateDir);
      }
    } catch (e) {
      lock.release();
      throw e;
    }
    return lock;
  }

  get held(): boolean {
    return this.db !== null;
  }

  /** Throws unless still held — a guard for write paths, not a liveness check. */
  assertHeld(): void {
    if (!this.db) throw new Error("archive lock is not held");
  }

  release(): void {
    if (!this.db) return;
    try {
      this.db.exec("ROLLBACK");
    } finally {
      this.db.close();
      this.db = null;
      HELD.delete(this);
    }
  }
}

function isBusy(e: unknown): boolean {
  const code = (e as { code?: string }).code ?? "";
  // Extended codes too (SQLITE_BUSY_RECOVERY, SQLITE_LOCKED_SHAREDCACHE, …).
  return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED") || /database is (locked|busy)/i.test(String(e));
}

/**
 * For `doctor`/`report`: is the lock held by a live process right now? Probes
 * with a non-blocking BEGIN EXCLUSIVE and immediately rolls back. Never breaks
 * a held lock. Must not be called by the process that holds it.
 */
export function probeLock(root: string, stateDir: string = defaultStateDir(root)): { held: boolean; info: LockInfo | null; leftoverFile: boolean } {
  const infoPath = lockInfoPath(root, stateDir);
  let info: LockInfo | null = null;
  if (existsSync(infoPath)) {
    try {
      info = JSON.parse(readFileSync(infoPath, "utf8")) as LockInfo;
    } catch {
      info = null;
    }
  }
  if (!existsSync(lockDbPath(root, stateDir))) return { held: false, info, leftoverFile: existsSync(infoPath) };
  const db = new Database(lockDbPath(root, stateDir), { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return { held: false, info, leftoverFile: existsSync(infoPath) };
  } catch (e) {
    if (isBusy(e)) return { held: true, info, leftoverFile: false };
    throw e;
  } finally {
    db.close();
  }
}

// --- writer claim (split mode) -------------------------------------------------

/**
 * In split mode the lock sits in a local, unsynced state dir, so it cannot see
 * a writer that uses another state dir — another Mac syncing the same archive,
 * or a command run without `PLAUDPORT_STATE_DIR`. The archive therefore records
 * which writer owns it: `<root>/.plaudport/writer.json`, holding an id derived
 * from this host's name and the absolute state dir (no secrets, no paths).
 *
 * - No claim: the legacy layout works as before; the first split-mode writer
 *   creates the claim ATOMICALLY (hard link of a complete file), so two
 *   first-time writers cannot both win and an existing claim is never replaced.
 * - A claim: only that writer may write. A different state dir, or a command
 *   with no state dir (legacy layout), is refused — before it creates a lock.
 * - An unreadable claim: everyone is refused; the owner decides.
 * - Moving the claim is deliberate: `plaudport doctor --claim-archive`.
 *
 * iCloud cannot coordinate two Macs that claim at the same instant before
 * either claim has synced; the one-writer operating rule still applies.
 */
export interface WriterClaim {
  schema: 1;
  writerId: string;
  host: string;
  claimedAt: string;
}

type ClaimState = { kind: "none" } | { kind: "ok"; claim: WriterClaim } | { kind: "unreadable" };

export class ArchiveClaimedError extends Error {
  constructor(readonly claim: WriterClaim | null, reason: "other-writer" | "legacy-layout" | "unreadable") {
    super(
      reason === "unreadable"
        ? "this archive's writer claim (.plaudport/writer.json) cannot be read, so no PlaudPort may write it; " +
            "check the file (e.g. an iCloud conflict), then run `plaudport doctor --claim-archive` on the one writer"
        : reason === "legacy-layout"
          ? `this archive is claimed by a PlaudPort writer that keeps its state outside the archive (host ${claim!.host}, since ${claim!.claimedAt}); ` +
            "set PLAUDPORT_STATE_DIR to that writer's state dir, or move the claim with `plaudport doctor --claim-archive`"
          : `this archive is claimed by another PlaudPort writer (host ${claim!.host}, since ${claim!.claimedAt}); ` +
            "only one writer may use it. If that writer is retired, run `plaudport doctor --claim-archive` here",
    );
    this.name = "ArchiveClaimedError";
  }
}

const claimPath = (root: string) => join(archiveStateDir(root), "writer.json");

/** Test seam: runs between "no claim yet" and creating the first one. */
export const TEST_HOOKS: { beforeFirstClaim?: () => void } = {};

export function writerId(stateDir: string, host = hostname()): string {
  return createHash("sha256").update(`${host}\0${resolve(stateDir)}`).digest("hex").slice(0, 16);
}

function readClaimState(root: string): ClaimState {
  const p = claimPath(root);
  if (!existsSync(p)) return { kind: "none" };
  try {
    const c = JSON.parse(readFileSync(p, "utf8")) as WriterClaim;
    return c && c.schema === 1 && typeof c.writerId === "string" && typeof c.host === "string" ? { kind: "ok", claim: c } : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

export function readClaim(root: string): WriterClaim | null {
  const s = readClaimState(root);
  return s.kind === "ok" ? s.claim : null;
}

/** For doctor: the claim, or that one exists but cannot be read. */
export function inspectClaim(root: string): WriterClaim | "unreadable" | null {
  const s = readClaimState(root);
  return s.kind === "ok" ? s.claim : s.kind === "unreadable" ? "unreadable" : null;
}

function refuseUnlessMine(st: ClaimState, split: boolean, stateDir: string): void {
  if (st.kind === "none") return;
  if (st.kind === "unreadable") throw new ArchiveClaimedError(null, "unreadable");
  if (!split) throw new ArchiveClaimedError(st.claim, "legacy-layout");
  if (st.claim.writerId !== writerId(stateDir)) throw new ArchiveClaimedError(st.claim, "other-writer");
}

function claimJson(stateDir: string, now: Date): string {
  const c: WriterClaim = { schema: 1, writerId: writerId(stateDir), host: hostname(), claimedAt: now.toISOString() };
  return JSON.stringify(c, null, 2) + "\n";
}

/** Create the first claim; false if one already exists (never replaced). */
function createClaimExclusive(root: string, stateDir: string, now: Date): boolean {
  ensureDirDurable(archiveStateDir(root));
  const tmp = `${claimPath(root)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o644);
  try {
    writeSync(fd, claimJson(stateDir, now));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, claimPath(root)); // atomic; fails if a claim exists
    fsyncDir(archiveStateDir(root));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/** Deliberate move of the claim (`doctor --claim-archive`): replaces atomically. */
function replaceClaim(root: string, stateDir: string, now: Date): void {
  ensureDirDurable(archiveStateDir(root));
  writeFileAtomic(claimPath(root), claimJson(stateDir, now));
  fsyncDir(archiveStateDir(root));
}

/** Is a legacy-layout writer (lock inside the archive) running? Never creates the file. */
function legacyLockHeld(root: string): boolean {
  if (!existsSync(lockDbPath(root))) return false;
  return probeLock(root).held;
}

/**
 * Make this writer the archive's writer (split mode). Takes the local lock so
 * it never races this Mac's own pull; the owner asserts no other writer runs.
 */
export function claimArchive(root: string, stateDir: string, now: Date = new Date()): { claim: WriterClaim; previous: WriterClaim | "unreadable" | null } | "busy" {
  if (!isSplit(root, stateDir)) throw new Error("--claim-archive only applies with PLAUDPORT_STATE_DIR set (split layout)");
  const previous = inspectClaim(root);
  const lock = ArchiveLock.tryAcquire(root, now, stateDir, true);
  if (!lock) return "busy";
  lock.release();
  return { claim: readClaim(root)!, previous };
}
