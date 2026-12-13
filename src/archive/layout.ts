import { join, relative, sep } from "node:path";

/**
 * Archive layout (PRD FR14, P0-PLAN §6): `<root>/<YYYY>/<MM>/<id>/`, with YYYY/MM
 * taken from the recording's `start_at` in UTC. The directory is fixed at first
 * sight; a later change to `start_at` in Plaud never moves it (the ledger
 * remembers the dir).
 */

export const STATE_DIR = ".plaudport";
export const MANIFEST = "manifest.json";
export const AUDIO = "audio.mp3";
export const META = "meta.json";

/** A Plaud file id is used as a directory name, so it must be inert. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) throw new Error(`unsafe recording id shape (${id.length} chars); refusing to use it as a path`);
}

export function recordingRelDir(id: string, startAt: string): string {
  assertSafeId(id);
  const d = new Date(startAt);
  if (Number.isNaN(d.getTime())) throw new Error("recording start_at is not a valid timestamp");
  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${yyyy}/${mm}/${id}`;
}

export function absDir(root: string, rel: string): string {
  return join(root, ...rel.split("/"));
}

export function relDir(root: string, abs: string): string {
  return relative(root, abs).split(sep).join("/");
}

export function revName(n: number): string {
  return `rev-${String(n).padStart(4, "0")}`;
}

export function revNumber(name: string): number | null {
  const m = /^rev-(\d{4,})$/.exec(name);
  return m ? Number(m[1]) : null;
}

/*
 * Two places hold PlaudPort's own files:
 *
 *   archive state  `<root>/.plaudport/` — what belongs to the ARCHIVE and must
 *                  travel with it: discovery coverage (`discovery.json`) and,
 *                  in split mode, the writer claim (`writer.json`).
 *   local state    the SQLite ledger, the writer lock, run reports and gate
 *                  scratch files (which can hold a signed URL). By default this
 *                  is the same `<root>/.plaudport/` (the legacy layout); with
 *                  `PLAUDPORT_STATE_DIR` it is a separate, unsynced directory,
 *                  so a synced archive (e.g. iCloud Drive) never carries SQLite
 *                  files, a lock, or a URL.
 *
 * Every path helper takes the local state dir explicitly; omitting it means
 * the legacy layout.
 */

/** The archive's own state dir (discovery coverage, writer claim). */
export function archiveStateDir(root: string): string {
  return join(root, STATE_DIR);
}
/** Local state when `PLAUDPORT_STATE_DIR` is unset: inside the archive (legacy). */
export function defaultStateDir(root: string): string {
  return join(root, STATE_DIR);
}

export function lockDbPath(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, "lock.sqlite");
}
export function lockInfoPath(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, "lock");
}
export function ledgerPath(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, "ledger.sqlite");
}
export function reportsDir(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, "reports");
}
export function gateDir(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, "gate");
}
