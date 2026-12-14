import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureDirDurable, fsyncDir, writeFileAtomic } from "./fsx.js";
import { defaultStateDir } from "./layout.js";
import { StateDirError } from "./errors.js";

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

export { StateDirError };

/** Test seams shared by the lock and the path checks (never set in production). */
export const TEST_HOOKS: {
  beforeFirstClaim?: () => void;
  beforeMachineIdPublish?: () => void;
  beforeEmptyIdRecovery?: () => void;
  beforeWriteReport?: () => void;
  /** Home dir for the maybe-synced checks. */
  home?: string;
} = {};

/**
 * The real path of `p`: its longest existing ancestor resolved through
 * symlinks, plus the rest. A DANGLING symlink along the way is followed to
 * where it points (existsSync is false for one, and a later create would
 * follow it there) — Codex review of b0c6605, F1.
 */
export function resolveReal(p: string, depth = 0): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    if (existsSync(cur)) {
      try {
        return join(realpathSync.native(cur), ...[...rest].reverse());
      } catch {
        return join(cur, ...[...rest].reverse());
      }
    }
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink() && depth < 40) {
      const target = resolve(dirname(cur), readlinkSync(cur));
      return resolveReal(join(target, ...[...rest].reverse()), depth + 1);
    }
    const up = dirname(cur);
    if (up === cur) return join(cur, ...[...rest].reverse());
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
/**
 * Every file and folder PlaudPort itself creates in a state dir. Each must be
 * a real (non-symlink) entry that resolves inside the state dir, outside the
 * archive (split layout) and outside any maybe-synced folder — the state
 * dir's own path being safe is not enough (Codex review of b0c6605, F1).
 */
export const MANAGED_STATE_ENTRIES = [
  ...["ledger.sqlite", "lock.sqlite"].flatMap((f) => [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]),
  "lock",
  "archive.json",
  "archive.json.tmp",
  "reports",
  "gate",
  "gate/g3b.json",
] as const;

/**
 * The archive's own state files (`<root>/.plaudport/`), and their atomic-write
 * temp names: none may be a symlink, or a write could land in its target
 * (Codex review of 5beab9e, F1).
 */
export const ARCHIVE_STATE_ENTRIES = ["writer.json", "writer.json.tmp", "discovery.json", "discovery.json.tmp"] as const;

export function archiveEntryErrors(root: string): string[] {
  return ARCHIVE_STATE_ENTRIES.filter((rel) => lstatSync(join(root, ".plaudport", rel), { throwIfNoEntry: false })?.isSymbolicLink()).map(
    (rel) => `archive entry .plaudport/${rel} is a symlink; PlaudPort's archive state files must be real files`,
  );
}

/** Problems with the entries inside a state dir (either layout); empty when safe. */
export function stateEntryErrors(archiveRoot: string, stateDir: string, home: string = homedir()): string[] {
  const errs: string[] = [];
  const split = isSplit(archiveRoot, stateDir);
  for (const rel of MANAGED_STATE_ENTRIES) {
    const p = join(stateDir, ...rel.split("/"));
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      errs.push(`state entry ${rel} is a symlink; PlaudPort's ledger, lock, reports and gate files must be real files in the state dir`);
      continue;
    }
    if (!isWithin(stateDir, p) || (split && isWithin(archiveRoot, p)) || maybeSynced(p, home)) {
      errs.push(`state entry ${rel} resolves outside the local state dir (or into the archive or a synced folder)`);
    }
  }
  return errs;
}

export function statePathErrors(
  archiveRoot: string,
  stateDir: string,
  home: string = homedir(),
  /** Also check the entries inside the state dir (off only for config parsing, so `doctor` can still run and report them). */
  opts: { entries?: boolean } = {},
): string[] {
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
  if (opts.entries !== false && !errs.length) errs.push(...stateEntryErrors(archiveRoot, stateDir, home));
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

/**
 * Before ANY command opens the ledger or a lock — readers (report, dry-run,
 * compare-only, gate) as well as writers. Split layout: paths safe and the
 * state dir bound to this archive. Legacy layout (state inside the archive):
 * refused when the archive is claimed by a split-layout writer (its old
 * in-archive ledger is stale) or may be synced — even a read-only open of a
 * WAL ledger recreates `-wal`/`-shm` next to it, in the synced tree (Codex
 * review of dbf528c, F4).
 */
export function assertStateFor(root: string, stateDir: string = defaultStateDir(root), home: string = TEST_HOOKS.home ?? homedir()): void {
  const archErrs = archiveEntryErrors(root);
  if (archErrs.length) throw new StateDirError(archErrs.join("; "));
  if (!isSplit(root, stateDir)) {
    if (existsSync(join(root, ".plaudport", "writer.json"))) {
      throw new StateDirError(
        "this archive is claimed by a PlaudPort writer that keeps its state outside the archive; set PLAUDPORT_STATE_DIR to that writer's state dir (the ledger inside the archive is not the current one)",
        { claimed: true },
      );
    }
    if (maybeSynced(root, home)) {
      throw new StateDirError(
        "this archive is in a folder that may be synced (iCloud Drive, Documents or Desktop); set PLAUDPORT_STATE_DIR to an unsynced local folder — PlaudPort will not open a ledger or lock inside a synced archive",
      );
    }
    const errs = stateEntryErrors(root, stateDir, home);
    if (errs.length) throw new StateDirError(errs.join("; "));
    return;
  }
  assertStatePaths(root, stateDir, home);
  checkBinding(root, stateDir, { create: false });
}
