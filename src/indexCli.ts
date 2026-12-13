import { requirePipelineConfig } from "./config.js";
import { ledgerPath } from "./archive/layout.js";
import { ArchiveLock } from "./archive/lock.js";
import { diffDerived, Ledger } from "./ledger/db.js";
import { rebuildIndex } from "./ledger/sweep.js";

/**
 * plaudport index rebuild — recreate the ledger's derived tables from the
 * archive's manifests alone (FR14c), under the archive lock. Run history
 * (`runs`, `defects`) is observational and is kept, not reproduced.
 */

const [sub, ...rest] = process.argv.slice(2);
if (sub !== "rebuild" || rest.length) {
  console.error("Usage: plaudport index rebuild");
  process.exit(1);
}
const cfg = requirePipelineConfig();
let lock: ArchiveLock | null;
try {
  lock = ArchiveLock.tryAcquire(cfg.archiveRoot, new Date(), cfg.stateDir);
} catch (e) {
  console.error((e as Error).message);
  process.exit((e as Error).name === "ArchiveClaimedError" ? 3 : 1);
}
if (!lock) {
  console.error("archive busy: another PlaudPort process holds the archive lock");
  process.exit(3);
}
const ledger = new Ledger(ledgerPath(cfg.archiveRoot, cfg.stateDir));
try {
  // G7 evidence: compare the rebuilt derived tables with the index they
  // replace (counts only). Right after a pull, 0 differences is expected.
  const before = ledger.dumpDerived();
  const r = rebuildIndex(cfg.archiveRoot, ledger, lock);
  const differences = diffDerived(before, ledger.dumpDerived());
  console.log(
    `index rebuilt from ${r.scanned} recording dir(s): ${ledger.count()} indexed` +
      (r.completed ? `, ${r.completed} interrupted init(s) completed` : "") +
      (r.removed ? `, ${r.removed} empty dir(s) removed` : "") +
      (r.corrupt.length ? `, ${r.corrupt.length} CORRUPT (excluded)` : "") +
      (r.orphaned.length ? `, ${r.orphaned.length} with audio/revisions but NO manifest (left untouched, not indexed)` : "") +
      (r.fellBack.length ? `, ${r.fellBack.length} on a previous revision (manifest-mismatch)` : ""),
  );
  console.log(
    differences === 0
      ? "derived tables identical to the index they replaced (recordings, recording_artifacts, sync_lag_samples)"
      : `derived tables differ from the index they replaced in ${differences} row(s) — expected only if the index was stale (e.g. not right after a pull)`,
  );
  if (r.corrupt.length || r.orphaned.length) process.exitCode = 1;
} finally {
  ledger.close();
  lock.release();
}
