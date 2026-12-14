import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defaultStateDir, gateDir, ledgerPath } from "../archive/layout.js";
import { inspectClaim } from "../archive/lock.js";
import { assertStateFor, isSplit, isWithin, maybeSynced, StateDirError } from "../archive/statePaths.js";
import { Ledger } from "../ledger/db.js";
import { DownloadError, downloadToPart } from "../pull/download.js";
import type { RecordingSource } from "../sources/types.js";

/**
 * Gate check G3b (P0-PLAN §9; PRD §9 (c)): a REAL presigned audio URL,
 * deliberately kept past its 24 h expiry, is rejected by storage — and a fresh
 * one from get_file then downloads the same audio. Evidence class (b).
 *
 *   start   take one archived recording's URL now and keep it
 *   finish  ≥ 24 h later: the old URL must be refused; a refreshed URL must
 *           download bytes whose sha256 equals the archived audio's
 *
 * The kept URL is a bearer credential for one recording's audio: it is stored
 * only in the LOCAL state dir's `gate/` (owner-only, never in a synced tree)
 * and deleted by `finish`. `assertGateScratch` checks the real destination
 * before the URL is fetched or written (Codex review of 79633e7, F2). Nothing is written to Plaud and nothing in the archive changes;
 * downloads go to a temp dir and are removed.
 */

export const G3B_MIN_AGE_HOURS = 24;

interface Kept {
  id: string;
  url: string;
  issuedAt: string;
}

const keptPath = (root: string, stateDir: string) => join(gateDir(root, stateDir), "g3b.json");

/**
 * Where the kept URL may go, checked BEFORE the ledger is opened or a URL is
 * fetched or written:
 * - legacy layout (no PLAUDPORT_STATE_DIR): refused for an archive that a
 *   split-layout writer has claimed (its old in-archive ledger may still be
 *   there) or that may be synced — the URL would land in the synced tree;
 * - either layout: the scratch dir must RESOLVE inside the state dir, outside
 *   the archive and outside any maybe-synced folder (a symlinked `gate/`
 *   must not redirect it).
 */
export function assertGateScratch(root: string, stateDir: string, home: string = homedir()): void {
  if (!isSplit(root, stateDir)) {
    if (inspectClaim(root) !== null) {
      throw new StateDirError(
        "this archive is claimed by a writer that keeps its state outside the archive; run the gate with that PLAUDPORT_STATE_DIR (a signed URL must not be stored in the archive)",
      );
    }
    if (maybeSynced(root, home)) {
      throw new StateDirError("this archive may be synced; set PLAUDPORT_STATE_DIR to an unsynced local folder before running the gate (it keeps a signed URL)");
    }
  } else assertStateFor(root, stateDir);
  const g = gateDir(root, stateDir);
  const bad = !isWithin(stateDir, g) || (isSplit(root, stateDir) && isWithin(root, g)) || maybeSynced(g, home);
  if (bad) throw new StateDirError("the gate's scratch folder resolves outside the local state dir (e.g. a symlink); refusing to store a signed URL there");
  const k = keptPath(root, stateDir);
  if (lstatSync(k, { throwIfNoEntry: false })?.isSymbolicLink()) throw new StateDirError("the gate's kept-URL file is a symlink; refusing to write through it");
}

/** Write the kept URL without following a symlink at the final path. */
function writeKept(path: string, data: string): void {
  rmSync(path, { force: true }); // removes a regular file or a dangling/real symlink itself, never its target
  const fd = openSync(path, "wx", 0o600); // O_CREAT|O_EXCL: fails rather than follow a symlink planted meanwhile
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export async function g3bStart(
  root: string,
  source: RecordingSource,
  now = new Date(),
  stateDir: string = defaultStateDir(root),
  home: string = homedir(),
): Promise<{ issuedAt: string; finishAfter: string }> {
  assertGateScratch(root, stateDir, home); // before the ledger is opened or a URL fetched
  if (!existsSync(ledgerPath(root, stateDir))) throw new Error("no archive yet — run `plaudport pull` first");
  const l = new Ledger(ledgerPath(root, stateDir), { readonly: true });
  const row = l.db.prepare("SELECT id FROM recordings WHERE audio_state='audio_ok' ORDER BY start_at DESC LIMIT 1").get() as { id: string } | undefined;
  l.close();
  if (!row) throw new Error("no recording with archived audio yet — run `plaudport pull` first");
  const d = await source.detail(row.id);
  if (!d.audioUrl) throw new Error("Plaud returned no audio URL for that recording; try again in a few minutes");
  mkdirSync(gateDir(root, stateDir), { recursive: true, mode: 0o700 });
  assertGateScratch(root, stateDir, home); // again, now that the dir exists
  const kept: Kept = { id: row.id, url: d.audioUrl, issuedAt: now.toISOString() };
  writeKept(keptPath(root, stateDir), JSON.stringify(kept));
  return { issuedAt: kept.issuedAt, finishAfter: new Date(now.getTime() + G3B_MIN_AGE_HOURS * 3_600_000).toISOString() };
}

export interface G3bResult {
  ageHours: number;
  staleStatus: number | null;
  staleRefused: boolean;
  refreshedDownloaded: boolean;
  hashMatchesArchive: boolean;
  pass: boolean;
}

export async function g3bFinish(
  root: string,
  source: RecordingSource,
  opts: { isAllowedHost: (h: string) => boolean; now?: Date; minAgeHours?: number; stateDir?: string; home?: string },
): Promise<G3bResult> {
  const stateDir = opts.stateDir ?? defaultStateDir(root);
  assertGateScratch(root, stateDir, opts.home);
  if (!existsSync(keptPath(root, stateDir))) throw new Error("nothing kept — run `plaudport gate g3b start` first");
  const kept = JSON.parse(readFileSync(keptPath(root, stateDir), "utf8")) as Kept;
  const now = opts.now ?? new Date();
  const ageHours = (now.getTime() - Date.parse(kept.issuedAt)) / 3_600_000;
  const minAge = opts.minAgeHours ?? G3B_MIN_AGE_HOURS;
  if (ageHours < minAge) {
    throw new Error(`the kept URL is ${ageHours.toFixed(1)} h old; run finish after ${new Date(Date.parse(kept.issuedAt) + minAge * 3_600_000).toISOString()}`);
  }
  const l = new Ledger(ledgerPath(root, stateDir), { readonly: true });
  const row = l.get(kept.id);
  l.close();

  const tmp = mkdtempSync(join(tmpdir(), "plaudport-g3b-"));
  const dl = { isAllowedHost: opts.isAllowedHost, idleTimeoutMs: 60_000 };
  try {
    let staleStatus: number | null = null;
    let staleRefused = false;
    try {
      await downloadToPart(kept.url, join(tmp, "stale.part"), dl);
    } catch (e) {
      if (e instanceof DownloadError) {
        staleStatus = e.status;
        staleRefused = e.status === 403;
      } else throw e;
    }
    const fresh = await source.detail(kept.id);
    let refreshedDownloaded = false;
    let hashMatchesArchive = false;
    if (fresh.audioUrl) {
      const r = await downloadToPart(fresh.audioUrl, join(tmp, "fresh.part"), dl);
      refreshedDownloaded = true;
      hashMatchesArchive = !!row?.audio_sha256 && r.sha256 === row.audio_sha256;
    }
    rmSync(keptPath(root, stateDir), { force: true }); // the kept credential is gone either way
    return {
      ageHours,
      staleStatus,
      staleRefused,
      refreshedDownloaded,
      hashMatchesArchive,
      pass: staleRefused && refreshedDownloaded && hashMatchesArchive,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
