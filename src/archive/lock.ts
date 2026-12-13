import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { ensureDirDurable, fsyncDir, writeFileAtomic } from "./fsx.js";
import { archiveStateDir, defaultStateDir, lockDbPath, lockInfoPath } from "./layout.js";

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
    if (isSplit(root, stateDir)) {
      try {
        const claim = readClaim(root);
        if (!claim || takeClaim) writeClaim(root, stateDir, now);
        else if (claim.writerId !== writerId(stateDir)) throw new ArchiveClaimedError(claim);
      } catch (e) {
        lock.release();
        throw e;
      }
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
 * a writer on another Mac that syncs the same archive. The archive therefore
 * records which writer owns it: `<root>/.plaudport/writer.json`, holding an id
 * derived from this host's name and the absolute state dir (no secrets, no
 * paths). A writer whose id differs refuses to write until the owner moves the
 * claim deliberately (`plaudport doctor --claim-archive`). A synced folder has
 * no locking of its own, so this is the cross-machine half of single-writer
 * protection; it cannot stop two Macs that start at the same instant before
 * either claim has synced — the documented rule is still one writer.
 */
export interface WriterClaim {
  schema: 1;
  writerId: string;
  host: string;
  claimedAt: string;
}

export class ArchiveClaimedError extends Error {
  constructor(readonly claim: WriterClaim) {
    super(
      `this archive is claimed by another PlaudPort writer (host ${claim.host}, since ${claim.claimedAt}); ` +
        "only one writer may use it. If that writer is retired, run `plaudport doctor --claim-archive` here",
    );
    this.name = "ArchiveClaimedError";
  }
}

const claimPath = (root: string) => join(archiveStateDir(root), "writer.json");

export function isSplit(root: string, stateDir: string): boolean {
  return resolve(stateDir) !== resolve(defaultStateDir(root));
}

export function writerId(stateDir: string, host = hostname()): string {
  return createHash("sha256").update(`${host}\0${resolve(stateDir)}`).digest("hex").slice(0, 16);
}

export function readClaim(root: string): WriterClaim | null {
  const p = claimPath(root);
  if (!existsSync(p)) return null;
  try {
    const c = JSON.parse(readFileSync(p, "utf8")) as WriterClaim;
    return c.schema === 1 && typeof c.writerId === "string" ? c : null;
  } catch {
    return null;
  }
}

function writeClaim(root: string, stateDir: string, now: Date): WriterClaim {
  const c: WriterClaim = { schema: 1, writerId: writerId(stateDir), host: hostname(), claimedAt: now.toISOString() };
  ensureDirDurable(archiveStateDir(root));
  writeFileAtomic(claimPath(root), JSON.stringify(c, null, 2) + "\n");
  fsyncDir(archiveStateDir(root));
  return c;
}

/**
 * Make this writer the archive's writer (split mode). Takes the local lock so
 * it never races this Mac's own pull; the owner asserts no other Mac writes.
 */
export function claimArchive(root: string, stateDir: string, now: Date = new Date()): { claim: WriterClaim; previous: WriterClaim | null } | "busy" {
  if (!isSplit(root, stateDir)) throw new Error("--claim-archive only applies with PLAUDPORT_STATE_DIR set (split layout)");
  const previous = readClaim(root);
  const lock = ArchiveLock.tryAcquire(root, now, stateDir, true);
  if (!lock) return "busy";
  lock.release();
  return { claim: readClaim(root)!, previous };
}
