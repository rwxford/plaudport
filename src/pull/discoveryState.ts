import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fsyncDir, writeFileAtomic } from "../archive/fsx.js";
import { STATE_DIR } from "../archive/layout.js";

/**
 * What discovery has COMPLETED, so an interrupted listing can never move the
 * next overlap window past recordings it did not reach (FR1a; private review of
 * 95fcf41, finding 1).
 *
 * Listing runs newest-first and saves each recording as it goes, so after an
 * interruption the ledger's newest `start_at` is ahead of what was actually
 * covered. Two facts are therefore kept here, in the archive (not the derived
 * ledger), and written atomically under the archive lock:
 *
 *   coveredMaxStartAt  newest start_at seen by a listing that ran to the end;
 *                      the ordinary window is computed from this
 *   pending            the range of a listing that started but did not finish;
 *                      kept until a completed listing covers it
 *
 * This is not a high-water-mark cursor: discovery is still by id with an
 * overlap, and still re-lists the overlap every run. A lost file degrades to
 * the earlier behaviour (window from the ledger's newest recording), and the
 * weekly `--reconcile` remains the backstop.
 */

export interface DiscoveryState {
  schema: 1;
  coveredMaxStartAt: string | null;
  pending: { from: string; to: string } | null;
}

const path = (root: string) => join(root, STATE_DIR, "discovery.json");

export function readDiscoveryState(root: string): DiscoveryState | null {
  if (!existsSync(path(root))) return null;
  try {
    const s = JSON.parse(readFileSync(path(root), "utf8")) as DiscoveryState;
    return s.schema === 1 ? s : null;
  } catch {
    return null;
  }
}

export function writeDiscoveryState(root: string, s: DiscoveryState): void {
  writeFileAtomic(path(root), JSON.stringify(s, null, 2) + "\n");
  fsyncDir(join(root, STATE_DIR));
}

/** The pending range after starting a listing over `w`. */
export function withPending(s: DiscoveryState, w: { from: string; to: string }): DiscoveryState {
  const p = s.pending;
  return {
    ...s,
    pending: p ? { from: p.from < w.from ? p.from : w.from, to: p.to > w.to ? p.to : w.to } : { ...w },
  };
}

/** The state after a listing over `w` completed, having seen `listedMax`. */
export function afterComplete(s: DiscoveryState, w: { from: string; to: string }, listedMax: string | null): DiscoveryState {
  const covered =
    s.coveredMaxStartAt && listedMax ? (s.coveredMaxStartAt > listedMax ? s.coveredMaxStartAt : listedMax) : s.coveredMaxStartAt ?? listedMax;
  const p = s.pending;
  const coversPending = p !== null && w.from <= p.from && w.to >= p.to;
  return { schema: 1, coveredMaxStartAt: covered, pending: coversPending ? null : p };
}
