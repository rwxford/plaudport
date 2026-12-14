import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ensureDirDurable, fsyncDir, writeFileAtomic } from "./fsx.js";
import { archiveStateDir, defaultStateDir, lockDbPath, lockInfoPath } from "./layout.js";
import { archiveEntryErrors, assertStatePaths, checkBinding, isSplit, maybeSynced, resolveReal, stateEntryErrors, StateDirError, TEST_HOOKS } from "./statePaths.js";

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

/**
 * The per-ARCHIVE local lock (Codex review of 79633e7, F1). The state-dir
 * lock only excludes writers sharing one state dir, so two state dirs on the
 * same Mac — e.g. an old writer still running while `doctor --claim-archive`
 * moves the claim to a new one — could both write. Every writer, in either
 * layout, and every claim transfer therefore also takes one OS lock keyed by
 * the archive's canonical (resolved) path, in an unsynced per-user dir.
 */
export function hostLockDir(home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? join(home, "Library", "Application Support", "PlaudPort", "locks") : join(home, ".local", "share", "plaudport", "locks");
}
export function hostLockPath(root: string): string {
  return join(hostLockDir(), `archive-${createHash("sha256").update(resolveReal(root)).digest("hex").slice(0, 24)}.sqlite`);
}

/** BEGIN EXCLUSIVE on `path`, non-blocking: the open db, or null when another holder has it. */
function lockFile(path: string): Database.Database | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (e) {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    if (isBusy(e)) return null;
    throw e;
  }
}

function unlockFile(db: Database.Database): void {
  try {
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

export class ArchiveLock {
  private constructor(
    private db: Database.Database | null,
    private archiveDb: Database.Database | null,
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
    // Legacy layout in a folder that may be synced: the ledger, lock and run
    // reports would land in the synced tree (FR14a, D9). Refused before
    // anything is created — the owner's pilot P4 found exactly these files
    // from a run without PLAUDPORT_STATE_DIR.
    else if (maybeSynced(root, TEST_HOOKS.home ?? homedir())) {
      throw new StateDirError(
        "this archive is in a folder that may be synced (iCloud Drive, Documents or Desktop); set PLAUDPORT_STATE_DIR to an unsynced local folder so the ledger, lock and reports stay out of it",
      );
    }
    // The archive's own state files (claim, discovery) and their temp names
    // must not be symlinks, in either layout — refused before any lock is taken.
    {
      const errs = archiveEntryErrors(root);
      if (errs.length) throw new StateDirError(errs.join("; "));
    }
    // Legacy layout: the files inside <archive>/.plaudport must be real files
    // too (no symlink escaping into a synced folder) — Codex review of b0c6605.
    if (!split) {
      const errs = stateEntryErrors(root, stateDir, TEST_HOOKS.home ?? homedir());
      if (errs.length) throw new StateDirError(errs.join("; "));
    }
    // A claimed archive is written only by its claimant: refuse before creating
    // a lock file anywhere (F1 — a legacy-mode command must not slip past it).
    if (!takeClaim) refuseUnlessMine(readClaimState(root), split, stateDir);
    // The per-archive lock first: one writer (or claim transfer) per archive
    // on this Mac, whatever state dir it uses.
    ensureDirDurable(hostLockDir());
    const archiveDb = lockFile(hostLockPath(root));
    if (!archiveDb) return null;
    // Everything after the per-archive lock is inside its cleanup scope: a
    // failed setup (e.g. ENOTDIR for the state dir) must not leak it (Codex
    // review of 415e9c6, F2).
    let db: Database.Database | null;
    try {
      ensureDirDurable(stateDir);
      db = lockFile(lockDbPath(root, stateDir));
    } catch (e) {
      unlockFile(archiveDb);
      throw e;
    }
    if (!db) {
      unlockFile(archiveDb);
      return null;
    }
    const info: LockInfo = { pid: process.pid, host: hostname(), startedAt: now.toISOString() };
    try {
      writeNoFollow(lockInfoPath(root, stateDir), JSON.stringify(info) + "\n");
    } catch {
      /* informational only */
    }
    const lock = new ArchiveLock(db, archiveDb, root, info);
    HELD.add(lock);
    try {
      if (split) {
        // A writer that takes only the original in-archive SQLite lock (any
        // version, e.g. `main`) may be running: report busy BEFORE publishing a
        // first claim or a replacement, so a busy result never changes
        // writer.json (Codex review of 415e9c6, F1).
        if (legacyLockHeld(root)) {
          lock.release();
          return null;
        }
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
    const db = this.db;
    const archiveDb = this.archiveDb;
    this.db = null;
    this.archiveDb = null;
    HELD.delete(this);
    try {
      unlockFile(db);
    } finally {
      if (archiveDb) unlockFile(archiveDb);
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
  // Held if this state dir's lock OR the archive's per-archive lock is taken
  // (a writer using another state dir on this Mac holds only the latter).
  const held = probeFile(lockDbPath(root, stateDir)) || probeFile(hostLockPath(root));
  return held ? { held: true, info, leftoverFile: false } : { held: false, info, leftoverFile: existsSync(infoPath) };
}

/**
 * Only the per-archive local lock — for doctor on a claimed or maybe-synced
 * legacy setup, where opening `<archive>/.plaudport/lock.sqlite` must not
 * happen (Codex review of dbf528c, F4).
 */
export function probeArchiveLock(root: string): boolean {
  return probeFile(hostLockPath(root));
}

/** Write a small file without following a symlink at its path (replaces a regular file). */
export function writeNoFollow(path: string, data: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new StateDirError(`${path} is a symlink; refusing to write through it`);
  rmSync(path, { force: true });
  const fd = openSync(path, "wx", 0o600); // O_CREAT|O_EXCL: never follows a symlink planted meanwhile
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Is an existing lock file held by someone? Never creates it, never opens through a symlink. */
function probeFile(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  if (!existsSync(path)) return false;
  const db = new Database(path, { timeout: 0, fileMustExist: true });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return false;
  } catch (e) {
    if (isBusy(e)) return true;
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
 * from this Mac's PlaudPort machine id and the absolute state dir (no secrets,
 * no paths; the recorded host name is a label for people only).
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
export { TEST_HOOKS };

/**
 * This Mac's PlaudPort identity: a random id created once in the unsynced
 * per-user app-support folder. NOT the host name — macOS changes
 * `os.hostname()` with the network (e.g. `name.local` at home, a DHCP name
 * elsewhere), which made one Mac look like another writer (owner's pilot,
 * 2026-12-14).
 */
export function machineIdPath(home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  return join(dirname(hostLockDir(home, platform)), "machine-id");
}

function machineId(): string {
  return ensureMachineId(machineIdPath());
}

/**
 * Read this Mac's machine id at `p`, creating it on first use.
 *
 * - Fast path: a valid id is returned without locking.
 * - Otherwise, all creation and recovery happens under an exclusive lock on
 *   `<p>.lock` (same unsynced folder), so two processes never both recover:
 *   before, two that both saw an EMPTY file could each unlink the path and
 *   one would delete the other's freshly published valid id (Codex review of
 *   8c0d5eb, F2). Under the lock the file is re-read first.
 * - Publication is atomic (Codex review of 415e9c6, F3): the id is written
 *   and fsynced to a unique owner-only temp file, then hard-linked into place,
 *   never replacing an existing id; `p` never exists without its contents.
 * - An EMPTY file can only be an older version's non-atomic create, which is
 *   not an id. It is replaced only once it is older than MACHINE_ID_STALE_MS,
 *   so an older version still writing it is given time to finish.
 */
const MACHINE_ID_STALE_MS = 10_000;

export function ensureMachineId(p: string): string {
  const valid = (v: string) => /^[0-9a-f]{32}$/.test(v);
  const read = (): string | null => (existsSync(p) ? readFileSync(p, "utf8").trim() : null);
  const fast = read();
  if (fast !== null && valid(fast)) return fast;

  ensureDirDurable(dirname(p));
  const lockDb = new Database(`${p}.lock`, { timeout: MACHINE_ID_STALE_MS + 5_000 });
  try {
    lockDb.exec("BEGIN EXCLUSIVE"); // waits for another initializer; never two at once
    for (;;) {
      const v = read();
      if (v !== null && valid(v)) return v;
      if (v === null) break; // nothing there: create below
      if (v !== "") throw new Error(`PlaudPort's machine id (${p}) is damaged; remove it and run \`plaudport doctor --claim-archive\``);
      // Empty: wait until it is stale (an older version may still be writing it).
      const age = Date.now() - statSync(p).mtimeMs;
      if (age >= MACHINE_ID_STALE_MS) {
        TEST_HOOKS.beforeEmptyIdRecovery?.();
        unlinkSync(p); // safe: we hold the lock and just saw it empty and stale
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(100, MACHINE_ID_STALE_MS - age));
    }
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, randomBytes(16).toString("hex") + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      TEST_HOOKS.beforeMachineIdPublish?.();
      linkSync(tmp, p); // atomic; never replaces an existing id
      fsyncDir(dirname(p));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // an older version published meanwhile
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
    const out = read();
    if (out === null || !valid(out)) throw new Error(`could not initialize PlaudPort's machine id (${p})`);
    return out;
  } finally {
    try {
      lockDb.exec("ROLLBACK");
    } catch {
      /* not in a transaction */
    }
    lockDb.close();
  }
}

/** Which writer this is: this Mac's machine id + the absolute state dir. Stable across host-name changes. */
export function writerId(stateDir: string): string {
  return createHash("sha256").update(`${machineId()}\0${resolve(stateDir)}`).digest("hex").slice(0, 16);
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
  return probeFile(lockDbPath(root)); // the in-archive lock only (we hold the per-archive one)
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
