import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureDirDurable, fsyncDir, writeFileAtomic } from "./fsx.js";
import { defaultStateDir } from "./layout.js";

/**
 * Where local state may live, checked on REAL paths (PRD FR14a, NFR2, D9).
 *
 * A path is judged by what it resolves to, not how it is spelled: an
 * "unsynced" state dir that is a symlink into ~/Documents (or into the
 * archive) would otherwise put the SQLite ledger, the lock and gate scratch
 * holding a signed URL into the synced tree (Codex review of 03102c6, F2).
 * Containment compares path COMPONENTS, so a child literally named `..state`
 * is inside, not outside.
 */

export class StateDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateDirError";
  }
}

/** The real path of `p`: its longest existing ancestor resolved through symlinks, plus the rest. */
export function resolveReal(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    if (existsSync(cur)) {
      try {
        return join(realpathSync.native(cur), ...rest.reverse());
      } catch {
        return join(cur, ...rest.reverse());
      }
    }
    const up = dirname(cur);
    if (up === cur) return join(cur, ...rest.reverse());
    rest.push(cur.slice(up.length).replace(/^[\\/]+/, ""));
    cur = up;
  }
}

/** Is `child` the same as, or inside, `parent`? On resolved paths, by component. */
export function isWithin(parent: string, child: string): boolean {
  const r = relative(resolveReal(parent), resolveReal(child));
  if (r === "") return true;
  if (isAbsolute(r)) return false;
  return r.split(sep)[0] !== "..";
}

/**
 * Folders macOS may sync to iCloud Drive: iCloud Drive itself, and Desktop and
 * Documents (synced when "Desktop & Documents Folders" is on, which a path
 * cannot tell). Judged on resolved paths.
 */
export function maybeSynced(path: string, home: string = homedir()): boolean {
  return [join(home, "Library", "Mobile Documents"), join(home, "Documents"), join(home, "Desktop")].some((d) => isWithin(d, path));
}

/** Problems with a split-layout state dir; empty when it is usable. */
export function statePathErrors(archiveRoot: string, stateDir: string, home: string = homedir()): string[] {
  const errs: string[] = [];
  if (isWithin(archiveRoot, stateDir)) {
    errs.push("PLAUDPORT_STATE_DIR: must be outside PLAUDPORT_ARCHIVE_ROOT once symlinks are resolved (leave it unset to keep state inside the archive)");
  } else if (isWithin(stateDir, archiveRoot)) {
    errs.push("PLAUDPORT_STATE_DIR: must not contain PLAUDPORT_ARCHIVE_ROOT");
  }
  if (maybeSynced(stateDir, home)) {
    errs.push(
      "PLAUDPORT_STATE_DIR: resolves into a folder that may be synced (iCloud Drive, Documents or Desktop); " +
        "use an unsynced local path such as ~/Library/Application Support/PlaudPort/state",
    );
  }
  return errs;
}

export function isSplit(root: string, stateDir: string): boolean {
  return resolve(stateDir) !== resolve(defaultStateDir(root));
}

/** Throws StateDirError when a split-layout state dir is not safe to use. No-op for the legacy layout. */
export function assertStatePaths(root: string, stateDir: string, home: string = homedir()): void {
  if (!isSplit(root, stateDir)) return;
  const errs = statePathErrors(root, stateDir, home);
  if (errs.length) throw new StateDirError(errs.join("; "));
}

// --- one archive per state dir (Codex review of 03102c6, F3) -------------------

/**
 * A split-layout state dir serves exactly one archive: its ledger, lock and
 * run reports describe that archive only. `<stateDir>/archive.json` records
 * the archive's resolved path the first time a writer uses the state dir;
 * every later command — writer or reader — refuses a different archive
 * instead of silently mixing two archives into one ledger.
 */
interface Binding {
  schema: 1;
  archiveRoot: string;
}

const bindingPath = (stateDir: string) => join(stateDir, "archive.json");

export function readBinding(stateDir: string): Binding | "unreadable" | null {
  const p = bindingPath(stateDir);
  if (!existsSync(p)) return null;
  try {
    const b = JSON.parse(readFileSync(p, "utf8")) as Binding;
    return b.schema === 1 && typeof b.archiveRoot === "string" ? b : "unreadable";
  } catch {
    return "unreadable";
  }
}

/**
 * Split layout only: refuse when `stateDir` belongs to another archive (or its
 * binding cannot be read); with `create`, record the binding if there is none.
 * Writers call it holding the lock; readers without `create`.
 */
export function checkBinding(root: string, stateDir: string, opts: { create: boolean }): void {
  if (!isSplit(root, stateDir)) return;
  const b = readBinding(stateDir);
  const mine = resolveReal(root);
  if (b === "unreadable") throw new StateDirError(`the state dir's archive binding (${bindingPath(stateDir)}) cannot be read; refusing to guess which archive it serves`);
  if (b && b.archiveRoot !== mine) {
    throw new StateDirError(
      "PLAUDPORT_STATE_DIR already serves a different archive; one state dir per archive. " +
        "Use a separate PLAUDPORT_STATE_DIR for this archive (its ledger can be rebuilt with `plaudport index rebuild`)",
    );
  }
  if (!b && opts.create) {
    ensureDirDurable(stateDir);
    writeFileAtomic(bindingPath(stateDir), JSON.stringify({ schema: 1, archiveRoot: mine } satisfies Binding, null, 2) + "\n");
    fsyncDir(stateDir);
  }
}

/** For read-only entry points (report, dry-run, compare-only, gate): paths safe and state dir bound to this archive. */
export function assertStateFor(root: string, stateDir: string): void {
  assertStatePaths(root, stateDir);
  checkBinding(root, stateDir, { create: false });
}
