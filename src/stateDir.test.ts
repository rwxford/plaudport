import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { absDir, archiveStateDir, AUDIO, ledgerPath } from "./archive/layout.js";
import { ArchiveClaimedError, ArchiveLock, claimArchive, readClaim } from "./archive/lock.js";
import { parsePipelineSettings, type PipelineConfig } from "./config.js";
import { g3bStart } from "./gate/g3b.js";
import { Ledger } from "./ledger/db.js";
import { rebuildIndex } from "./ledger/sweep.js";
import { readDiscoveryState, writeDiscoveryState } from "./pull/discoveryState.js";
import { EXIT, runPull, type PullOptions } from "./pull/pull.js";
import { buildReport } from "./report.js";
import { FakePlaud, fakeRecording } from "./testing/fakePlaud.js";
import { tempRoot } from "./testing/fixtures.js";

// Split layout (PLAUDPORT_STATE_DIR): an archive in a synced folder (iCloud
// Drive) with the SQLite ledger, writer lock, run reports and gate scratch in a
// local, unsynced state dir. PRD FR14a–c, NFR2; the legacy layout is unchanged.

const T = new Date("2026-11-05T12:00:00Z");
const H = 3_600_000;
const allow = (h: string) => h.startsWith("127.0.0.1");

function setup(opts: { split: boolean; stateDir?: string; lateFromRun?: number } = { split: true }) {
  // "Documents/PlaudPort Archive" mimics the owner's path, space included.
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const root = join(home, "Documents", "PlaudPort Archive");
  const stateDir = opts.stateDir ?? join(home, "Library", "Application Support", "PlaudPort", "state");
  const env: Record<string, string> = { PLAUDPORT_ARCHIVE_ROOT: "~/Documents/PlaudPort Archive" };
  if (opts.split) env.PLAUDPORT_STATE_DIR = stateDir.startsWith(home) ? "~/" + relative(home, stateDir) : stateDir;
  const p = parsePipelineSettings(env, home);
  assert.ok(p.ok, p.ok ? "" : p.errors.join("; "));
  const cfg = (p as { config: PipelineConfig }).config;
  assert.equal(cfg.archiveRoot, root);
  const recs = [1, 2, 3].map((n) => fakeRecording(n, `2026-11-0${n}T09:00:00`));
  const late = fakeRecording(4, "2026-11-02T15:00:00", { visibleFromRun: opts.lateFromRun ?? 999 }); // a late sync, when a test wants one
  const fake = new FakePlaud({ recordings: [...recs, late] });
  const pull = (o: PullOptions, now: Date, c: PipelineConfig = cfg) =>
    runPull(o, { cfg: c, openSource: () => fake.open(), isAllowedHost: allow, now: () => now, rand: () => 0.5, log: () => {} });
  return { home, root, stateDir: cfg.stateDir, cfg, fake, pull, recs, late };
}

/** Every file under `dir`, relative, sorted. */
function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? walk(p, base) : [relative(base, p).split("\\").join("/")];
    })
    .sort();
}

const STATE_FILE = /(\.sqlite(-wal|-shm|-journal)?$|(^|\/)lock$|(^|\/)reports\/|(^|\/)gate\/)/;

test("config: PLAUDPORT_STATE_DIR is optional; unset keeps the legacy layout; set must be absolute and outside the archive", () => {
  const home = "/Users/owner";
  const legacy = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: "/data/archive" }, home);
  assert.ok(legacy.ok);
  assert.equal(legacy.ok && legacy.config.stateDir, "/data/archive/.plaudport");
  assert.equal(legacy.ok && legacy.config.splitState, false);
  const dflt = parsePipelineSettings({}, home);
  assert.equal(dflt.ok && dflt.config.stateDir, "data/archive/.plaudport"); // relative default unchanged

  const split = parsePipelineSettings(
    { PLAUDPORT_ARCHIVE_ROOT: "~/Documents/PlaudPort Archive", PLAUDPORT_STATE_DIR: "~/Library/Application Support/PlaudPort/state" },
    home,
  );
  assert.ok(split.ok);
  assert.equal(split.ok && split.config.archiveRoot, "/Users/owner/Documents/PlaudPort Archive");
  assert.equal(split.ok && split.config.stateDir, "/Users/owner/Library/Application Support/PlaudPort/state");
  assert.equal(split.ok && split.config.splitState, true);

  const bad = (env: Record<string, string>, re: RegExp) => {
    const r = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: "/a/archive", ...env }, home);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.errors.join(";"), re);
  };
  bad({ PLAUDPORT_STATE_DIR: "relative/state" }, /absolute/);
  bad({ PLAUDPORT_STATE_DIR: "/a/archive/.plaudport" }, /outside PLAUDPORT_ARCHIVE_ROOT/);
  bad({ PLAUDPORT_STATE_DIR: "/a/archive" }, /outside PLAUDPORT_ARCHIVE_ROOT/);
  bad({ PLAUDPORT_STATE_DIR: "/a" }, /must not contain/);
});

test("legacy layout (no PLAUDPORT_STATE_DIR): ledger, lock and reports stay in <archive>/.plaudport, no writer claim", async () => {
  const s = setup({ split: false });
  assert.equal(s.stateDir, join(s.root, ".plaudport"));
  assert.equal((await s.pull({ since: "2026-11-01" }, T)).exitCode, EXIT.ok);
  const files = walk(join(s.root, ".plaudport"));
  assert.ok(files.includes("ledger.sqlite"));
  assert.ok(files.includes("lock.sqlite"));
  assert.ok(files.includes("discovery.json"));
  assert.ok(files.some((f) => f.startsWith("reports/")));
  assert.ok(!files.includes("writer.json"), "the legacy lock already lives with the archive; no claim");
});

test("split layout: pull, compare-only, report, index rebuild and the gate create no SQLite, lock, report or gate files in the synced archive", async () => {
  const s = setup();
  assert.equal((await s.pull({ since: "2026-11-01" }, T)).exitCode, EXIT.ok);
  assert.equal((await s.pull({}, new Date(T.getTime() + 1 * H))).exitCode, EXIT.ok);
  assert.equal((await s.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 2 * H))).exitCode, EXIT.ok);
  assert.equal((await s.pull({ dryRun: true }, new Date(T.getTime() + 3 * H))).exitCode, EXIT.ok);
  const rep = await buildReport(s.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, lag: true, stateDir: s.stateDir });
  assert.equal(rep?.recordings, 3);
  assert.equal(await buildReport(s.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7 }), null, "no ledger in the archive");
  const lock = ArchiveLock.tryAcquire(s.root, T, s.stateDir)!;
  const l = new Ledger(ledgerPath(s.root, s.stateDir));
  rebuildIndex(s.root, l, lock);
  l.close();
  lock.release();
  const src = await s.fake.open();
  try {
    await g3bStart(s.root, src, T, s.stateDir); // keeps a signed URL: must be local
  } finally {
    await src.close();
  }

  const inArchive = walk(s.root);
  assert.deepEqual(inArchive.filter((f) => STATE_FILE.test(f)), [], "no SQLite, lock, reports or gate files in the archive");
  assert.deepEqual(walk(archiveStateDir(s.root)), ["discovery.json", "writer.json"], "only archive-owned state travels with the archive");
  assert.ok(inArchive.some((f) => f.endsWith(`/${AUDIO}`)));
  const local = walk(s.stateDir);
  for (const f of ["ledger.sqlite", "lock.sqlite", "lock", "gate/g3b.json"]) assert.ok(local.includes(f), f);
  assert.ok(local.some((f) => f.startsWith("reports/")));
});

const CHILD = join(dirname(fileURLToPath(import.meta.url)), "testing", "lockChild.ts");
function holder(args: string[]): { proc: ChildProcess; line: Promise<string> } {
  const proc = spawn(process.execPath, ["--import", "tsx", CHILD, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  const line = new Promise<string>((res) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) res(buf.slice(0, buf.indexOf("\n")));
    });
    proc.on("exit", () => res(buf.trim()));
  });
  return { proc, line };
}

test("split layout: single writer — the local lock excludes a second process; another writer's claim is refused until moved deliberately", async () => {
  const s = setup();
  await s.pull({ since: "2026-11-01" }, T);
  const h = holder(["hold", s.root, s.stateDir]);
  try {
    assert.equal(await h.line, "HELD");
    const busy = await s.pull({}, new Date(T.getTime() + H));
    assert.equal(busy.exitCode, EXIT.busy, "a second pull on this Mac is refused while the lock is held");
    assert.equal(ArchiveLock.tryAcquire(s.root, T, s.stateDir), null);
  } finally {
    h.proc.kill("SIGKILL");
    await new Promise((r) => h.proc.on("exit", r));
  }
  assert.equal((await s.pull({}, new Date(T.getTime() + 2 * H))).exitCode, EXIT.ok, "free again once the holder exits");

  // Another Mac (here: another local state dir) syncing the same archive.
  const otherState = join(s.home, "other-mac-state");
  const other = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: s.root, PLAUDPORT_STATE_DIR: otherState }, s.home);
  assert.ok(other.ok);
  const otherCfg = (other as { config: PipelineConfig }).config;
  const before = walk(s.root).filter((f) => !f.startsWith(".plaudport/"));
  const refused = await s.pull({}, new Date(T.getTime() + 3 * H), otherCfg);
  assert.equal(refused.exitCode, EXIT.busy);
  assert.match(refused.report.note ?? "", /claimed by another writer/);
  assert.deepEqual(walk(s.root).filter((f) => !f.startsWith(".plaudport/")), before, "the refused writer changed nothing");
  assert.throws(() => ArchiveLock.tryAcquire(s.root, T, otherState), ArchiveClaimedError);

  const moved = claimArchive(s.root, otherState, new Date(T.getTime() + 4 * H));
  assert.notEqual(moved, "busy");
  assert.equal((await s.pull({}, new Date(T.getTime() + 5 * H), otherCfg)).exitCode, EXIT.ok, "the new writer may write after the deliberate claim");
  assert.equal((await s.pull({}, new Date(T.getTime() + 6 * H))).exitCode, EXIT.busy, "and the old one is now refused");
});

test("split layout: losing the local state dir — index rebuild from manifests into a fresh local ledger reproduces the derived tables; discovery coverage and pending range survive", async () => {
  const s = setup({ split: true, lateFromRun: 3 });
  await s.pull({ since: "2026-11-01" }, T);
  await s.pull({}, new Date(T.getTime() + 1 * H));
  // An unfinished earlier listing: its range must survive the loss of local state.
  writeDiscoveryState(s.root, { ...readDiscoveryState(s.root)!, pending: { from: "2026-10-01", to: "2026-11-06" } });
  const disc = readDiscoveryState(s.root);
  const l0 = new Ledger(ledgerPath(s.root, s.stateDir), { readonly: true });
  const before = l0.dumpDerived();
  l0.close();

  rmSync(s.stateDir, { recursive: true, force: true }); // e.g. a new Mac account, or a wiped Library
  assert.deepEqual(readDiscoveryState(s.root), disc, "coverage and pending range live with the archive");
  const lock = ArchiveLock.tryAcquire(s.root, T, s.stateDir)!; // same Mac, same path: still this writer
  const l = new Ledger(ledgerPath(s.root, s.stateDir));
  rebuildIndex(s.root, l, lock);
  assert.equal(l.dumpDerived(), before, "derived tables rebuilt identically from manifests alone (FR14c)");
  l.close();
  lock.release();

  // The next ordinary pull resumes the pending range and finds the late recording.
  const next = await s.pull({}, new Date(T.getTime() + 2 * H));
  assert.equal(next.exitCode, EXIT.ok);
  assert.equal(next.report.run.window?.from, "2026-10-01", "pending range resumed after the restart");
  assert.equal(next.report.newIds, 1);
  assert.equal(readClaim(s.root) !== null, true);
});

test("split layout: offloaded audio (iCloud 'Remove Download') is neither re-downloaded, duplicated nor reported missing", async () => {
  const s = setup();
  await s.pull({ since: "2026-11-01" }, T);
  const l = new Ledger(ledgerPath(s.root, s.stateDir), { readonly: true });
  const dirs = (l.db.prepare("SELECT dir FROM recordings").all() as { dir: string }[]).map((r) => absDir(s.root, r.dir));
  l.close();
  // Older macOS replaces an offloaded file with a `.name.icloud` placeholder; a
  // pull must not depend on the audio bytes being present locally.
  for (const d of dirs) renameSync(join(d, AUDIO), join(d, `.${AUDIO}.icloud`));
  const again = await s.pull({}, new Date(T.getTime() + 1 * H));
  assert.equal(again.exitCode, EXIT.ok);
  assert.equal(again.report.newIds, 0, "no duplicates");
  assert.equal(again.report.audio.attempted, 0, "no re-download");
  const cmp = await s.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 2 * H));
  assert.equal(cmp.exitCode, EXIT.ok);
  assert.equal(cmp.report.comparison?.missing, 0, "not reported missing");
  assert.equal(readdirSync(join(s.root, "2026", "11")).length, 3, "still one folder per recording");
});
