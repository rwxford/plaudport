import { closeSync, constants, existsSync, lstatSync, statSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { StateDirError } from "./errors.js";
import { dirname, resolve } from "node:path";

/**
 * Durable filesystem primitives for the archive (PRD FR14b, P0-PLAN §6).
 *
 * Every operation that matters to crash safety goes through here and is
 * reported to an optional hook. Tests use the hook two ways:
 *   - as a spy, to assert the `fsync` ordering is actually *issued*;
 *   - as a crash injector, by throwing `SimulatedCrash` at the Nth operation,
 *     which leaves the disk exactly as a killed process would.
 * Production code never sets the hook.
 */

export type FsOpKind = "mkdir" | "write" | "fsyncFile" | "fsyncDir" | "rename" | "remove";
export interface FsOp {
  op: FsOpKind;
  path: string;
  to?: string;
}

export class SimulatedCrash extends Error {
  constructor(public readonly at: FsOp) {
    super(`simulated crash before ${at.op} ${at.path}`);
  }
}

let hook: ((op: FsOp) => void) | null = null;

/** Install (or clear, with null) the test hook. Called BEFORE each operation. */
export function setFsHook(h: ((op: FsOp) => void) | null): void {
  hook = h;
}

function emit(op: FsOp): void {
  if (hook) hook(op);
}

export function fsyncFile(path: string): void {
  emit({ op: "fsyncFile", path });
  // O_NOFOLLOW: a symlink swapped in after the write is never opened (Codex review of 5beab9e).
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  // Close exactly once; a close error never masks an fsync error (Codex review of d785b2b).
  let err: unknown = null;
  try {
    fsyncSync(fd);
  } catch (e) {
    err = e;
  }
  try {
    closeSync(fd);
  } catch (e) {
    if (err === null) err = e;
  }
  if (err !== null) throw err;
}

/**
 * fsync a directory so a rename or create inside it survives power loss. Some
 * platforms refuse fsync on a directory fd (EINVAL/EISDIR/EPERM); there the
 * call is a best-effort no-op, which is the strongest guarantee available.
 */
export function fsyncDir(path: string): void {
  emit({ op: "fsyncDir", path });
  const fd = openSync(path, "r");
  let err: unknown = null;
  try {
    fsyncSync(fd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EISDIR" && code !== "EPERM" && code !== "EBADF") err = e;
  }
  try {
    closeSync(fd); // exactly once; never masks an fsync error
  } catch (e) {
    if (err === null) err = e;
  }
  if (err !== null) throw err;
}

export function renameDurable(from: string, to: string): void {
  emit({ op: "rename", path: from, to });
  renameSync(from, to);
}

/**
 * Create `path` with `data`, never following a symlink (Codex review of
 * 5beab9e, F1): a symlink at `path` is refused; a stale REGULAR file (crash
 * debris such as a leftover `*.tmp`) is removed first; the file is then
 * created with O_CREAT|O_EXCL, so a symlink planted in between makes the
 * create fail (EEXIST) instead of writing through it.
 */
export function writeRaw(path: string, data: string | Buffer): void {
  emit({ op: "write", path });
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new StateDirError(`${path} is a symlink; refusing to write through it`);
  if (st) unlinkSync(path); // a regular leftover: replaced, as before
  writeExclusive(path, data, 0o600);
}

/**
 * Write every byte of `data` to `fd`. `writeSync` may write fewer bytes than
 * asked (a short write); a single call that ignored its return value once let
 * a 3-byte `{"n` replace a valid manifest (Codex review of d1b6731, F1).
 * Loops until done; a call that writes nothing, or throws (e.g. ENOSPC),
 * stops the write.
 */
export function writeAll(fd: number, data: string | Buffer): void {
  const buf = typeof data === "string" ? Buffer.from(data) : data;
  for (let off = 0; off < buf.length; ) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (n <= 0) throw Object.assign(new Error("short write: no progress"), { code: "EIO" });
    off += n;
  }
}

/**
 * Create `path` exclusively (O_CREAT|O_EXCL: never follows a symlink) and
 * write all of `data`, optionally fsyncing before close. On ANY failure the
 * partial file is removed and the error rethrown, so nothing incomplete is
 * left for a later rename or link to publish.
 */
export function writeExclusive(path: string, data: string | Buffer, mode: number, opts: { fsync?: boolean } = {}): void {
  const fd = openSync(path, "wx", mode);
  // close(2) releases the fd even when it reports an error, so it is called
  // exactly once. On any failure — write, fsync, or the close itself — the
  // partial file is removed and the FIRST error is rethrown; a close error
  // never masks a write error (Codex review of d785b2b, F1).
  let closed = false;
  try {
    writeAll(fd, data);
    if (opts.fsync) fsyncSync(fd);
    closed = true;
    closeSync(fd);
  } catch (err) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        /* keep the original error */
      }
    }
    try {
      unlinkSync(path);
    } catch {
      /* best effort: already gone */
    }
    throw err;
  }
}

export function mkdirOne(path: string): void {
  emit({ op: "mkdir", path });
  mkdirSync(path, { mode: 0o700 });
}

/**
 * Write a file atomically within its directory: temp name → fsync → rename.
 * Does NOT fsync the directory; callers decide when the rename must be durable.
 */
export function writeFileAtomic(path: string, data: string | Buffer): void {
  // Fail closed on a symlink at the destination too, rather than silently
  // replacing the link (the temp file itself is created by writeRaw, no-follow).
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new StateDirError(`${path} is a symlink; refusing to replace it`);
  const tmp = `${path}.tmp`;
  writeRaw(tmp, data);
  fsyncFile(tmp);
  renameDurable(tmp, path);
}

/**
 * Create `target` and any missing ancestors below `stopAt` (which must exist),
 * then fsync each newly-created directory's PARENT, deepest first, up through
 * the nearest pre-existing ancestor (R2-4). Returns the directories created.
 */
export function mkdirsDurable(target: string, stopAt: string): string[] {
  const missing: string[] = [];
  let cur = target;
  while (cur !== stopAt && cur !== dirname(cur)) {
    if (existsSync(cur)) break;
    missing.unshift(cur);
    cur = dirname(cur);
  }
  for (const d of missing) {
    try {
      mkdirOne(d);
    } catch (e) {
      // Another process created it between our check and mkdir (e.g. two
      // first runs): accept it, so both reach the archive lock and the loser
      // reports "archive busy" instead of crashing (private re-review, F7).
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !statSync(d).isDirectory()) throw e;
    }
  }
  // Make each new entry durable: fsync the new dir itself, then its parent
  // (which records the entry). Deepest first so the chain is complete upward.
  for (const d of [...missing].reverse()) {
    fsyncDir(d);
    fsyncDir(dirname(d));
  }
  return missing;
}

/** Remove a file or directory tree (reported to the hook like every mutation). */
export function removeTree(path: string): void {
  emit({ op: "remove", path });
  rmSync(path, { recursive: true, force: true });
}

/**
 * Create `target` and any missing parents, fsyncing each new directory and
 * its parent up through the nearest pre-existing ancestor, so a power loss
 * cannot drop the archive root itself (private review of 95fcf41, finding 4).
 * A no-op when `target` already exists.
 */
export function ensureDirDurable(target: string): string[] {
  const abs = resolve(target);
  let ancestor = abs;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor);
  if (ancestor === abs) return [];
  return mkdirsDurable(abs, ancestor);
}
