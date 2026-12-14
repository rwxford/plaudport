import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { absDir, archiveStateDir, AUDIO, ledgerPath } from "./archive/layout.js";
import { ArchiveClaimedError, ArchiveLock, claimArchive, ensureMachineId, inspectClaim, machineIdPath, probeLock, readClaim, TEST_HOOKS, writerId } from "./archive/lock.js";
import { checkBinding, StateDirError } from "./archive/statePaths.js";
import { fsyncFile, writeExclusive } from "./archive/fsx.js";
import { commitManifest, initializeRecording as initRec, readRecording } from "./archive/revision.js";
import { defaultDoctorEnv, runDoctor } from "./doctor.js";
import { parsePullArgs } from "./pullCli.js";
import { parsePipelineSettings, type PipelineConfig } from "./config.js";
import { g3bStart } from "./gate/g3b.js";
import { Ledger } from "./ledger/db.js";
import { rebuildIndex } from "./ledger/sweep.js";
import { readDiscoveryState, writeDiscoveryState } from "./pull/discoveryState.js";
import { EXIT, runPull, type PullOptions } from "./pull/pull.js";
import { buildReport } from "./report.js";
import { FakePlaud, fakeRecording } from "./testing/fakePlaud.js";
import { initInput, tempRoot } from "./testing/fixtures.js";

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
  await assert.rejects(
    () => buildReport(s.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7 }),
    StateDirError,
    "without PLAUDPORT_STATE_DIR a claimed archive is refused before any ledger is opened",
  );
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

// --- Codex review of 03102c6 ----------------------------------------------------

const cfgFor = (root: string, stateDir?: string, home?: string): PipelineConfig => {
  const p = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root, ...(stateDir ? { PLAUDPORT_STATE_DIR: stateDir } : {}) }, home);
  assert.ok(p.ok, p.ok ? "" : p.errors.join("; "));
  return (p as { config: PipelineConfig }).config;
};

test("[codex 03102c6 F1] a legacy-layout command cannot write a claimed archive, and creates no lock in it", async () => {
  const s = setup();
  await s.pull({ since: "2026-11-01" }, T); // split writer: claims the archive
  const held = ArchiveLock.tryAcquire(s.root, T, s.stateDir)!; // and holds its lock
  try {
    assert.throws(() => ArchiveLock.tryAcquire(s.root), (e: unknown) => e instanceof ArchiveClaimedError && /PLAUDPORT_STATE_DIR/.test((e as Error).message));
    const legacy = await s.pull({}, new Date(T.getTime() + H), cfgFor(s.root));
    assert.equal(legacy.exitCode, EXIT.busy);
    assert.match(legacy.report.note ?? "", /claimed/);
  } finally {
    held.release();
  }
  assert.throws(() => ArchiveLock.tryAcquire(s.root), ArchiveClaimedError, "refused also when the split writer is idle");
  assert.deepEqual(walk(s.root).filter((f) => STATE_FILE.test(f)), [], "the refused legacy command created no lock or ledger in the archive");
});

test("[codex 03102c6 F1] a split writer refuses while a legacy-layout writer holds the lock; afterwards the claim wins", async () => {
  const s = setup();
  const h = holder(["hold", s.root]); // legacy layout: no claim yet
  try {
    assert.equal(await h.line, "HELD");
    assert.equal(ArchiveLock.tryAcquire(s.root, T, s.stateDir), null, "busy while the legacy writer runs");
    assert.equal(readClaim(s.root), null, "and nothing claimed while busy");
  } finally {
    h.proc.kill("SIGKILL");
    await new Promise((r) => h.proc.on("exit", r));
  }
  const ok = ArchiveLock.tryAcquire(s.root, T, s.stateDir);
  assert.ok(ok, "free once the legacy writer exits");
  ok!.release();
  assert.ok(readClaim(s.root), "the split writer's claim was recorded");
  assert.throws(() => ArchiveLock.tryAcquire(s.root), ArchiveClaimedError, "the next legacy run is refused");
});

test("[codex 03102c6 F1] first claim is atomic: another Mac's claim arriving (via sync) between check and create is never replaced", () => {
  const s = setup();
  const other = { schema: 1, writerId: "0123456789abcdef", host: "other-mac", claimedAt: "2026-12-13T00:00:00.000Z" };
  TEST_HOOKS.beforeFirstClaim = () => {
    TEST_HOOKS.beforeFirstClaim = undefined;
    mkdirSync(archiveStateDir(s.root), { recursive: true });
    writeFileSync(join(archiveStateDir(s.root), "writer.json"), JSON.stringify(other)); // as iCloud would deliver it
  };
  try {
    assert.throws(() => ArchiveLock.tryAcquire(s.root, T, s.stateDir), ArchiveClaimedError, "this writer loses");
  } finally {
    TEST_HOOKS.beforeFirstClaim = undefined;
  }
  assert.deepEqual(inspectClaim(s.root), other, "the existing claim was not replaced");
  assert.equal(readdirSync(archiveStateDir(s.root)).filter((n) => n.endsWith(".tmp")).length, 0, "no temp debris");
  // On ONE Mac, two state dirs cannot even interleave: the per-archive lock serializes them.
  const a = ArchiveLock.tryAcquire(join(s.home, "unused"), T); // unrelated archive: unaffected
  a?.release();
});

test("[codex 03102c6 F1] an unreadable claim refuses every writer until the owner moves it", async () => {
  const s = setup();
  await s.pull({ since: "2026-11-01" }, T);
  writeFileSync(join(archiveStateDir(s.root), "writer.json"), "{ not json");
  assert.throws(() => ArchiveLock.tryAcquire(s.root, T, s.stateDir), (e: unknown) => e instanceof ArchiveClaimedError && /cannot be read/.test((e as Error).message));
  assert.throws(() => ArchiveLock.tryAcquire(s.root), ArchiveClaimedError);
  assert.equal((await s.pull({}, new Date(T.getTime() + H))).exitCode, EXIT.busy);
  const moved = claimArchive(s.root, s.stateDir, T);
  assert.ok(moved !== "busy" && moved.previous === "unreadable");
  assert.equal((await s.pull({}, new Date(T.getTime() + 2 * H))).exitCode, EXIT.ok);
});

test("[codex 03102c6 F2] symlinked or '..name' state dirs that resolve into the archive or a synced folder are refused before anything is written", () => {
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const root = join(home, "Documents", "PlaudPort Archive");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(home, "Library", "Application Support"), { recursive: true });
  // Looks local, resolves into Documents (synced).
  symlinkSync(join(home, "Documents"), join(home, "Library", "Application Support", "docs-link"));
  const viaDocs = join(home, "Library", "Application Support", "docs-link", "state");
  // Looks local, resolves into the archive.
  symlinkSync(root, join(home, "archive-link"));
  const viaArchive = join(home, "archive-link", "state");
  const dotdot = join(root, "..state"); // a literal child named "..state"
  assert.equal(dotdot.startsWith(root + "/"), true);

  const errs = (stateDir: string) => {
    const p = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root, PLAUDPORT_STATE_DIR: stateDir }, home);
    return p.ok ? "" : p.errors.join("; ");
  };
  assert.match(errs(viaDocs), /may be synced/);
  assert.match(errs(viaArchive), /outside PLAUDPORT_ARCHIVE_ROOT/);
  assert.match(errs(dotdot), /outside PLAUDPORT_ARCHIVE_ROOT/);

  // Even if config were bypassed, the lock refuses before creating a file.
  assert.throws(() => ArchiveLock.tryAcquire(root, T, viaArchive), StateDirError);
  assert.equal(existsSync(join(root, "state")), false);
  assert.throws(() => ArchiveLock.tryAcquire(root, T, dotdot), StateDirError);
  assert.equal(existsSync(dotdot), false);

  // Doctor judges the resolved path too.
  const cfg = { ...cfgFor(join(home, "elsewhere-archive")), archiveRoot: root, stateDir: viaArchive, splitState: true };
  const d = runDoctor(defaultDoctorEnv(cfg, () => true));
  assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail");
});

test("[codex 03102c6 F3] one state dir per archive: a second archive is refused at every entry point, and the first stays intact", async () => {
  const a = setup();
  const bRoot = join(a.home, "Documents", "Archive B");
  const bCfg = { ...a.cfg, archiveRoot: bRoot }; // same PLAUDPORT_STATE_DIR
  assert.equal((await a.pull({ since: "2026-11-01" }, T)).exitCode, EXIT.ok);
  const before = await buildReport(a.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, stateDir: a.stateDir });
  assert.equal(before?.recordings, 3);

  const pullB = await a.pull({ since: "2026-11-01" }, new Date(T.getTime() + H), bCfg);
  assert.equal(pullB.exitCode, EXIT.error);
  assert.match(pullB.report.note ?? "", /different archive/);
  assert.equal(walk(bRoot).length, 0, "nothing written into archive B");
  for (const o of [{ dryRun: true }, { reconcile: true, compareOnly: true }] as PullOptions[]) {
    const r = await a.pull(o, new Date(T.getTime() + 2 * H), bCfg);
    assert.equal(r.exitCode, EXIT.error, JSON.stringify(o));
  }
  await assert.rejects(() => buildReport(bRoot, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, stateDir: a.stateDir }), StateDirError);
  const src = await a.fake.open();
  try {
    await assert.rejects(() => g3bStart(bRoot, src, T, a.stateDir), StateDirError);
  } finally {
    await src.close();
  }
  assert.throws(() => ArchiveLock.tryAcquire(bRoot, T, a.stateDir), StateDirError);
  const after = await buildReport(a.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, stateDir: a.stateDir });
  assert.equal(after?.recordings, 3, "archive A's report is not mixed with B");
});

test("[codex 03102c6 F4] pilot runs stay inside day D: bounded pulls never fetch the next day; compare-only --since D --until D checks exactly D", async () => {
  const D = "2026-11-02";
  const onD = fakeRecording(1, "2026-11-02T15:00:00");
  const later = fakeRecording(2, "2026-11-03T15:00:00");
  const fake = new FakePlaud({ recordings: [onD, later] });
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const cfg = cfgFor(join(home, "Documents", "PlaudPort Pilot"), join(home, "pilot-state"), home);
  const pull = (o: PullOptions, now: Date) =>
    runPull(o, { cfg, openSource: () => fake.open(), isAllowedHost: allow, now: () => now, rand: () => 0.5, log: () => {} });
  assert.deepEqual(parsePullArgs(["--reconcile", "--compare-only", "--since", D, "--until", D]), { reconcile: true, compareOnly: true, since: D, until: D });
  assert.throws(() => parsePullArgs(["--reconcile", "--until", D]), /whole library/);

  const cmp0 = await pull({ reconcile: true, compareOnly: true, since: D, until: D }, T);
  assert.equal(cmp0.exitCode, EXIT.defects, "before the pilot pull, D's recording is missing");
  assert.equal(cmp0.report.comparison?.missingInScope, 1, "only D counts, not the later day");
  assert.equal((await pull({ since: D, until: D }, T)).report.newIds, 1); // P2
  const p7 = await pull({ since: D, until: D }, new Date(T.getTime() + H)); // P7, bounded
  assert.equal(p7.report.newIds, 0);
  assert.equal(p7.report.audio.attempted, 0);
  const cmp = await pull({ reconcile: true, compareOnly: true, since: D, until: D }, new Date(T.getTime() + 2 * H)); // P8
  assert.equal(cmp.exitCode, EXIT.ok);
  assert.deepEqual(
    { listed: cmp.report.comparison?.listedInScope, archived: cmp.report.comparison?.archivedInScope, missing: cmp.report.comparison?.missingInScope, full: cmp.report.comparison?.fullLibrary },
    { listed: 1, archived: 1, missing: 0, full: false },
  );
  assert.equal(walk(cfg.archiveRoot).filter((f) => f.endsWith("/audio.mp3")).length, 1, "the later day's recording was never downloaded");
});

// --- Codex review of 79633e7 ------------------------------------------------------

test("[codex 79633e7 F1] a claim transfer while the current writer holds its lock is busy and preserves the claim; one writer per archive on this Mac", async () => {
  const s = setup();
  const stateB = join(s.home, "state-b");
  const a = ArchiveLock.tryAcquire(s.root, T, s.stateDir)!; // writer A: claims and holds
  const claimA = inspectClaim(s.root);
  try {
    assert.equal(claimArchive(s.root, stateB, T), "busy", "the transfer waits for A");
    assert.deepEqual(inspectClaim(s.root), claimA, "A's claim is untouched");
    assert.throws(() => ArchiveLock.tryAcquire(s.root, T, stateB), ArchiveClaimedError);
    assert.ok(a.held);
    a.assertHeld();
  } finally {
    a.release();
  }
  const moved = claimArchive(s.root, stateB, T);
  assert.ok(moved !== "busy");
  const b = ArchiveLock.tryAcquire(s.root, T, stateB)!;
  try {
    assert.ok(b.held);
    // While B holds, A can neither write nor take the claim back.
    assert.throws(() => ArchiveLock.tryAcquire(s.root, T, s.stateDir), ArchiveClaimedError);
    assert.equal(claimArchive(s.root, s.stateDir, T), "busy");
    assert.throws(() => ArchiveLock.tryAcquire(s.root, T), ArchiveClaimedError, "a legacy-layout command is refused before it touches a lock");
  } finally {
    b.release();
  }
});

test("[codex 79633e7 F2] gate: a legacy-layout run on a claimed archive (old ledger still in it) stores no signed URL in the archive", async () => {
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const root = join(home, "Archive");
  const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
  const run = (c: PipelineConfig) => runPull({ since: "2026-11-01" }, { cfg: c, openSource: () => fake.open(), isAllowedHost: allow, now: () => T, log: () => {} });
  assert.equal((await run(cfgFor(root))).exitCode, EXIT.ok); // legacy: ledger inside the archive
  const split = cfgFor(root, join(home, "state"));
  assert.equal((await run(split)).exitCode, EXIT.ok); // switched to split: claims the archive
  assert.ok(existsSync(join(root, ".plaudport", "ledger.sqlite")), "the old in-archive ledger is still there");
  const src = await fake.open();
  try {
    const before = fake.state().calls.get_file ?? 0;
    await assert.rejects(() => g3bStart(root, src, T), StateDirError); // no PLAUDPORT_STATE_DIR
    assert.equal(fake.state().calls.get_file ?? 0, before, "no URL was fetched");
  } finally {
    await src.close();
  }
  assert.equal(existsSync(join(root, ".plaudport", "gate")), false, "no gate scratch in the archive");
});

test("[codex 79633e7 F2] gate: a legacy archive that may be synced, and a symlinked gate/ in split state, are refused before any URL is fetched or written", async () => {
  // (a) legacy layout in a maybe-synced folder
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const synced = join(home, "Documents", "Legacy Archive");
  const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
  await runPull({ since: "2026-11-01" }, { cfg: cfgFor(synced), openSource: () => fake.open(), isAllowedHost: allow, now: () => T, log: () => {} });
  const src = await fake.open();
  try {
    await assert.rejects(() => g3bStart(synced, src, T, join(synced, ".plaudport"), home), /may be synced/);
    assert.equal(existsSync(join(synced, ".plaudport", "gate")), false);

    // (b) split state whose gate/ is a symlink into the archive
    const s = setup();
    await s.pull({ since: "2026-11-01" }, T);
    mkdirSync(join(s.root, ".plaudport", "trap"), { recursive: true });
    rmSync(join(s.stateDir, "gate"), { recursive: true, force: true });
    symlinkSync(join(s.root, ".plaudport", "trap"), join(s.stateDir, "gate"));
    const src2 = await s.fake.open();
    try {
      const before = s.fake.state().calls.get_file ?? 0;
      await assert.rejects(() => g3bStart(s.root, src2, T, s.stateDir), /resolves outside the local state dir/);
      assert.equal(s.fake.state().calls.get_file ?? 0, before, "no URL was fetched");
    } finally {
      await src2.close();
    }
    assert.deepEqual(readdirSync(join(s.root, ".plaudport", "trap")), [], "nothing written through the symlink");
  } finally {
    await src.close();
  }
});

test("[pilot 2026-12-14] the writer id does not depend on the host name: one Mac stays one writer when macOS renames its host", async () => {
  const s = setup();
  await s.pull({ since: "2026-11-01" }, T);
  const id = readFileSync(machineIdPath(), "utf8").trim();
  assert.match(id, /^[0-9a-f]{32}$/);
  const expected = createHash("sha256").update(`${id}\0${s.stateDir}`).digest("hex").slice(0, 16);
  assert.equal(writerId(s.stateDir), expected, "machine id + state dir only — no host name");
  // The claim's host is a label for people; it changing (as macOS does with the
  // network) must not make this Mac a different writer.
  const p = join(archiveStateDir(s.root), "writer.json");
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), host: "renamed-host.lan" }));
  assert.equal((await s.pull({}, new Date(T.getTime() + H))).exitCode, EXIT.ok);
});

test("[pilot P4] a run without PLAUDPORT_STATE_DIR on an archive that may be synced writes nothing into it", async () => {
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const root = join(home, "Documents", "PlaudPort Pilot");
  const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
  TEST_HOOKS.home = home;
  try {
    const r = await runPull({ since: "2026-11-01", until: "2026-11-02" }, { cfg: cfgFor(root), openSource: () => fake.open(), isAllowedHost: allow, now: () => T, log: () => {} });
    assert.equal(r.exitCode, EXIT.error);
    assert.match(r.report.note ?? "", /PLAUDPORT_STATE_DIR/);
    assert.throws(() => ArchiveLock.tryAcquire(root, T), StateDirError);
  } finally {
    TEST_HOOKS.home = undefined;
  }
  assert.deepEqual(walk(root), [], "no ledger, lock or report in the synced archive (the 6 files P4 found)");
  // The same archive with split state works.
  const ok = await runPull({ since: "2026-11-01", until: "2026-11-02" }, { cfg: cfgFor(root, join(home, "state"), home), openSource: () => fake.open(), isAllowedHost: allow, now: () => T, log: () => {} });
  assert.equal(ok.exitCode, EXIT.ok);
  assert.deepEqual(walk(root).filter((f) => STATE_FILE.test(f)), []);
});

// --- Codex reviews of 415e9c6 and dbf528c (same F1–F3; F4 new at dbf528c) -------------

/** A child process whose stdout lines can be awaited one by one. */
function lines(args: string[]) {
  const proc = spawn(process.execPath, ["--import", "tsx", CHILD, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  const queue: string[] = [];
  const waiters: ((l: string) => void)[] = [];
  let buf = "";
  proc.stdout!.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const w = waiters.shift();
      if (w) w(l);
      else queue.push(l);
    }
  });
  const exited = new Promise<number | null>((r) => proc.on("exit", (c) => r(c)));
  const next = () => new Promise<string>((r) => (queue.length ? r(queue.shift()!) : waiters.push(r)));
  return { proc, next, exited };
}

test("[codex dbf528c F1] a writer holding only the original in-archive lock (e.g. `main`): busy first claims and transfers change neither writer.json nor archive.json", async () => {
  const s = setup();
  mkdirSync(archiveStateDir(s.root), { recursive: true });
  const legacyDb = join(archiveStateDir(s.root), "lock.sqlite");
  const claimFile = join(archiveStateDir(s.root), "writer.json");
  const stateB = join(s.home, "state-b");
  const binding = (d: string) => join(d, "archive.json");

  // (1) Unclaimed archive: busy, and the claim stays MISSING.
  let h = lines(["hold-raw", legacyDb]);
  try {
    assert.equal(await h.next(), "HELD");
    assert.equal(claimArchive(s.root, stateB, T), "busy");
    assert.equal(ArchiveLock.tryAcquire(s.root, T, s.stateDir), null);
    assert.equal(existsSync(claimFile), false, "no writer.json published while busy");
    assert.equal(existsSync(binding(stateB)), false, "no archive.json for the new state dir");
    assert.equal(existsSync(binding(s.stateDir)), false);
  } finally {
    h.proc.kill("SIGKILL");
    await h.exited;
  }

  // (2) Claimed by state A: a busy transfer to B preserves A's writer.json exactly.
  ArchiveLock.tryAcquire(s.root, T, s.stateDir)!.release();
  const before = readFileSync(claimFile);
  h = lines(["hold-raw", legacyDb]);
  try {
    assert.equal(await h.next(), "HELD");
    assert.equal(claimArchive(s.root, stateB, T), "busy");
    assert.deepEqual(readFileSync(claimFile), before, "writer.json unchanged, byte for byte");
    assert.equal(existsSync(binding(stateB)), false, "no archive.json for state B");
    assert.equal(ArchiveLock.tryAcquire(s.root, T, s.stateDir), null, "the claimant is busy too");
    assert.deepEqual(readFileSync(claimFile), before);
  } finally {
    h.proc.kill("SIGKILL");
    await h.exited;
  }
});

test("[codex dbf528c F2] a failed state-dir setup (ENOTDIR) releases the per-archive lock; an immediate retry in the same process succeeds", () => {
  const s = setup();
  const file = join(s.home, "not-a-dir");
  writeFileSync(file, "x");
  assert.throws(() => ArchiveLock.tryAcquire(s.root, T, join(file, "state")), (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOTDIR");
  const lock = ArchiveLock.tryAcquire(s.root, T, s.stateDir);
  assert.ok(lock, "the per-archive lock was not leaked");
  lock!.release();
  assert.equal(lock!.held, false, "released cleanly");
  const again = ArchiveLock.tryAcquire(s.root, T, s.stateDir);
  assert.ok(again);
  again!.release();
});

test("[codex dbf528c F3] machine id across processes: a paused first initializer exposes no file, both get the same id; one killed before publication leaves the next free to succeed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-mid-")); // disposable, never the real app-support folder
  const p = join(dir, "machine-id");
  const gate = join(dir, "go");
  const first = lines(["machine-id", p, gate]);
  assert.equal(await first.next(), "PAUSED");
  assert.equal(existsSync(p), false, "nothing visible before publication (no empty file)");
  const second = lines(["machine-id", p]); // waits on the initializer lock while the first is paused
  let secondDone = false;
  const idBp = second.next().then((l) => ((secondDone = true), l.replace(/^ID /, "")));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(secondDone, false, "the second initializer waits; it never publishes a competing id");
  assert.equal(existsSync(p), false);
  writeFileSync(gate, "");
  const idA = (await first.next()).replace(/^ID /, "");
  const idB = await idBp;
  assert.match(idA, /^[0-9a-f]{32}$/);
  assert.equal(idB, idA, "both processes get the same id");
  assert.equal(readFileSync(p, "utf8").trim(), idA);
  assert.equal(await first.exited, 0);
  assert.equal(await second.exited, 0);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "no temp files left");

  // Interrupted before publication: killed while paused, nothing published.
  const p2 = join(dir, "machine-id-2");
  const dead = lines(["machine-id", p2, join(dir, "never")]);
  assert.equal(await dead.next(), "PAUSED");
  dead.proc.kill("SIGKILL");
  await dead.exited;
  assert.equal(existsSync(p2), false);
  const id2 = ensureMachineId(p2);
  assert.match(id2, /^[0-9a-f]{32}$/, "the next initialization succeeds");
  assert.equal(ensureMachineId(p2), id2, "and is stable");

  // A STALE empty file (an older version's non-atomic window) is not an id: replaced by a full one.
  const p3 = join(dir, "machine-id-3");
  writeFileSync(p3, "");
  utimesSync(p3, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.match(ensureMachineId(p3), /^[0-9a-f]{32}$/);
});

test("[codex dbf528c F3] machine id in one process via the hook: concurrent first use returns one id with no temp files; a crash before link leaves no file, never 0 bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-mid-"));
  const p = join(dir, "machine-id");
  // (1) Caller 1 pauses after writing its temp file; meanwhile another
  // publisher (another process, or an older PlaudPort that does not take the
  // initializer lock) links a complete id into place.
  const second = "0123456789abcdef0123456789abcdef";
  TEST_HOOKS.beforeMachineIdPublish = () => {
    TEST_HOOKS.beforeMachineIdPublish = undefined;
    assert.equal(existsSync(p), false, "caller 1's id is not visible before link");
    assert.equal(readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 1, "only its complete temp file exists");
    writeFileSync(`${p}.other`, `${second}\n`);
    linkSync(`${p}.other`, p);
    rmSync(`${p}.other`);
  };
  let first: string;
  try {
    first = ensureMachineId(p); // caller 1: link fails EEXIST, reads caller 2's id
  } finally {
    TEST_HOOKS.beforeMachineIdPublish = undefined;
  }
  assert.match(second, /^[0-9a-f]{32}$/);
  assert.equal(first, second);
  assert.equal(readFileSync(p, "utf8"), `${second}\n`);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

  // (2) Interrupted before link: nothing at the final path (not even 0 bytes); the next call succeeds.
  const p2 = join(dir, "machine-id-crash");
  TEST_HOOKS.beforeMachineIdPublish = () => {
    TEST_HOOKS.beforeMachineIdPublish = undefined;
    throw new Error("simulated crash before link");
  };
  try {
    assert.throws(() => ensureMachineId(p2), /simulated crash/);
  } finally {
    TEST_HOOKS.beforeMachineIdPublish = undefined;
  }
  assert.equal(existsSync(p2), false, "no machine-id file, so never an empty one");
  const id = ensureMachineId(p2);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
});

test("[codex dbf528c F4 / 8c0d5eb F1] without PLAUDPORT_STATE_DIR, report / dry-run / compare-only / doctor never open a ledger or lock inside a maybe-synced or claimed archive (no -wal/-shm recreated)", async () => {
  const Database = (await import("better-sqlite3")).default;
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  /** A leftover WAL-mode ledger.sqlite, with its -wal and -shm removed. */
  const leftoverLedger = (root: string) => {
    const dir = join(root, ".plaudport");
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "ledger.sqlite"));
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE recordings (id TEXT PRIMARY KEY)");
    db.close();
    for (const f of ["ledger.sqlite-wal", "ledger.sqlite-shm"]) rmSync(join(dir, f), { force: true });
    // and a leftover legacy lock, which doctor must not open either
    const l = new Database(join(dir, "lock.sqlite"));
    l.close();
    return dir;
  };
  let sourceOpened = 0;
  const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
  const deps = (c: PipelineConfig) => ({ cfg: c, openSource: () => (sourceOpened++, fake.open()), isAllowedHost: allow, now: () => T, log: () => {} });
  const check = async (root: string, expectBusy: boolean) => {
    const dir = leftoverLedger(root);
    const before = readdirSync(dir).sort();
    const cfg = cfgFor(root);
    await assert.rejects(() => buildReport(root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7 }), StateDirError);
    await assert.rejects(() => buildReport(root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, stateDir: join(root, ".plaudport") }), StateDirError);
    for (const o of [{ dryRun: true }, { reconcile: true, compareOnly: true }] as PullOptions[]) {
      const r = await runPull(o, deps(cfg));
      assert.equal(r.exitCode, expectBusy ? EXIT.busy : EXIT.error, JSON.stringify(o));
      assert.match(r.report.note ?? "", /PLAUDPORT_STATE_DIR/);
    }
    assert.equal(sourceOpened, 0, "Plaud never contacted");
    const d = runDoctor({ ...defaultDoctorEnv(cfg, () => true), home });
    assert.ok(d.checks.some((c) => (c.name === "Local state" || c.name === "Archive writer") && c.status === "fail"), "doctor reports the refusal as a failure");
    assert.equal(d.ok, false);
    assert.deepEqual(readdirSync(dir).sort(), before, "no -wal, -shm, -journal or other file created in .plaudport/");
    assert.equal(existsSync(join(dir, "ledger.sqlite-wal")), false);
    assert.equal(existsSync(join(dir, "ledger.sqlite-shm")), false);
  };
  TEST_HOOKS.home = home;
  try {
    // (a) legacy archive in a maybe-synced folder
    await check(join(home, "Documents", "SyncArchive"), false);
    // (b) an archive outside synced folders, claimed by a split-layout writer
    const claimed = join(home, "Elsewhere", "Archive");
    mkdirSync(join(claimed, ".plaudport"), { recursive: true });
    writeFileSync(join(claimed, ".plaudport", "writer.json"), JSON.stringify({ schema: 1, writerId: "0123456789abcdef", host: "split-writer", claimedAt: "2026-12-13T00:00:00.000Z" }));
    await check(claimed, true);
  } finally {
    TEST_HOOKS.home = undefined;
  }
});

test("[codex 8c0d5eb F2] two processes recovering a stale EMPTY machine-id never delete each other's valid id: both get the same one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-mid-"));
  const p = join(dir, "machine-id");
  writeFileSync(p, ""); // an older version's interrupted create
  utimesSync(p, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const gate = join(dir, "go");
  const a = lines(["machine-id-slow-unlink", p, gate]); // pauses about to unlink the empty file
  assert.equal(await a.next(), "PAUSED");
  const b = lines(["machine-id", p]);
  let bLine: string | null = null;
  const bp = b.next().then((l) => (bLine = l));
  await new Promise((r) => setTimeout(r, 300));
  writeFileSync(gate, "");
  const idA = (await a.next()).replace(/^ID /, "");
  const idB = (await bp, bLine as unknown as string).replace(/^ID /, "");
  assert.match(idA, /^[0-9a-f]{32}$/);
  assert.equal(idB, idA, "one id for both; neither deleted the other's");
  assert.equal(readFileSync(p, "utf8").trim(), idA, "the published id is the one both returned");
  assert.equal(await a.exited, 0);
  assert.equal(await b.exited, 0);
});

// --- Codex review of b0c6605: symlinks INSIDE a valid state dir ------------------

test("[codex b0c6605 F1] (a) a symlinked ledger.sqlite (live or dangling) into a synced folder: every command refuses, no sidecar is created, doctor fails", async () => {
  const Database = (await import("better-sqlite3")).default;
  for (const kind of ["live", "dangling"] as const) {
    const home = mkdtempSync(join(tmpdir(), "pp-home-"));
    const root = join(home, "Archive");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });
    const docs = join(home, "Documents", "old-ledger");
    mkdirSync(docs, { recursive: true });
    if (kind === "live") {
      const db = new Database(join(docs, "ledger.sqlite"));
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE recordings (id TEXT)");
      db.close();
      for (const f of ["-wal", "-shm"]) rmSync(join(docs, `ledger.sqlite${f}`), { force: true });
    }
    symlinkSync(join(docs, "ledger.sqlite"), join(stateDir, "ledger.sqlite"));
    const before = readdirSync(docs).sort();
    const cfg = cfgFor(root, stateDir, home);
    let opened = 0;
    const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
    const deps = { cfg, openSource: () => (opened++, fake.open()), isAllowedHost: allow, now: () => T, log: () => {} };
    TEST_HOOKS.home = home;
    try {
      await assert.rejects(() => buildReport(root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, stateDir }), StateDirError, kind);
      for (const o of [{ since: "2026-11-01" }, { dryRun: true }, { reconcile: true, compareOnly: true }] as PullOptions[]) {
        const r = await runPull(o, deps);
        assert.equal(r.exitCode, EXIT.error, `${kind} ${JSON.stringify(o)}`);
        assert.match(r.report.note ?? "", /symlink/);
      }
      assert.equal(opened, 0, "Plaud never contacted");
      assert.throws(() => ArchiveLock.tryAcquire(root, T, stateDir), StateDirError);
      const d = runDoctor({ ...defaultDoctorEnv(cfg, () => true), home });
      assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail", kind);
    } finally {
      TEST_HOOKS.home = undefined;
    }
    assert.deepEqual(readdirSync(docs).sort(), before, `${kind}: no ledger, -wal or -shm created in the synced folder`);
    assert.equal(existsSync(root) ? walk(root).filter((f) => STATE_FILE.test(f)).length : 0, 0);
  }
});

test("[codex b0c6605 F1] (b) a symlinked reports/ (into the archive, or into Documents) is refused, and a reports/ swapped in mid-run receives nothing", async () => {
  for (const into of ["archive", "documents"] as const) {
    const home = mkdtempSync(join(tmpdir(), "pp-home-"));
    const root = join(home, "Archive");
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true });
    const target = into === "archive" ? join(root, "trap") : join(home, "Documents", "trap");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(stateDir, "reports"));
    const cfg = cfgFor(root, stateDir, home);
    const fake = new FakePlaud({ recordings: [fakeRecording(1, "2026-11-02T09:00:00")] });
    TEST_HOOKS.home = home;
    try {
      const r = await runPull({ since: "2026-11-01" }, { cfg, openSource: () => fake.open(), isAllowedHost: allow, now: () => T, log: () => {} });
      assert.equal(r.exitCode, EXIT.error, into);
      assert.match(r.report.note ?? "", /reports is a symlink/);
      const d = runDoctor({ ...defaultDoctorEnv(cfg, () => true), home });
      assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail");
    } finally {
      TEST_HOOKS.home = undefined;
    }
    assert.deepEqual(readdirSync(target), [], `${into}: nothing written through the symlink`);
  }

  // Mid-run: reports/ is fine at the start, then replaced by a symlink just before the report is written.
  const s = setup();
  const trap = join(s.root, "trap");
  mkdirSync(trap, { recursive: true });
  TEST_HOOKS.beforeWriteReport = () => {
    TEST_HOOKS.beforeWriteReport = undefined;
    rmSync(join(s.stateDir, "reports"), { recursive: true, force: true });
    symlinkSync(trap, join(s.stateDir, "reports"));
  };
  try {
    const r = await s.pull({ since: "2026-11-01" }, T);
    assert.equal(r.exitCode, EXIT.ok, "the pull itself completes");
  } finally {
    TEST_HOOKS.beforeWriteReport = undefined;
  }
  assert.deepEqual(readdirSync(trap), [], "the run report was not written through the swapped-in symlink");
});

test("[codex b0c6605 F1] (c) a symlinked lock.sqlite, lock or archive.json into the archive: lock and doctor refuse without opening or creating anything there", async () => {
  for (const entry of ["lock.sqlite", "lock", "archive.json"]) {
    const home = mkdtempSync(join(tmpdir(), "pp-home-"));
    const root = join(home, "Archive");
    const stateDir = join(home, "state");
    const inArchive = join(root, ".plaudport", "trap");
    mkdirSync(inArchive, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(join(inArchive, entry), join(stateDir, entry)); // dangling: the target does not exist yet
    const cfg = cfgFor(root, stateDir, home);
    TEST_HOOKS.home = home;
    try {
      assert.throws(() => ArchiveLock.tryAcquire(root, T, stateDir), StateDirError, entry);
      assert.equal(probeLock(root, stateDir).held, false);
      const d = runDoctor({ ...defaultDoctorEnv(cfg, () => true), home });
      assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail", entry);
    } finally {
      TEST_HOOKS.home = undefined;
    }
    assert.deepEqual(readdirSync(inArchive), [], `${entry}: nothing created through the symlink`);
  }
});

test("[codex b0c6605 F1] legacy layout: a symlinked entry in <archive>/.plaudport escaping into a synced folder is refused", async () => {
  const home = mkdtempSync(join(tmpdir(), "pp-home-"));
  const root = join(home, "Local Archive");
  const docs = join(home, "Documents", "x");
  mkdirSync(docs, { recursive: true });
  mkdirSync(join(root, ".plaudport"), { recursive: true });
  symlinkSync(join(docs, "ledger.sqlite"), join(root, ".plaudport", "ledger.sqlite"));
  TEST_HOOKS.home = home;
  try {
    assert.throws(() => ArchiveLock.tryAcquire(root, T), StateDirError);
    await assert.rejects(() => buildReport(root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7 }), StateDirError);
    const d = runDoctor({ ...defaultDoctorEnv(cfgFor(root), () => true), home });
    assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail");
  } finally {
    TEST_HOOKS.home = undefined;
  }
  assert.deepEqual(readdirSync(docs), []);
});

test("[main + split] with PLAUDPORT_STATE_DIR set, pull records firstSeenBy and report --lag builds its readout from the local ledger", async () => {
  const s = setup({ split: true, lateFromRun: 3 });
  await s.pull({ since: "2026-11-01" }, T); // range
  await s.pull({}, new Date(T.getTime() + 1 * H)); // ordinary, nothing new
  const late = await s.pull({}, new Date(T.getTime() + 2 * H)); // ordinary, finds the late recording
  assert.equal(late.report.newIds, 1);
  assert.equal((await (async () => {
    const l = new Ledger(ledgerPath(s.root, s.stateDir), { readonly: true });
    try {
      return (l.db.prepare("SELECT first_seen_by b FROM sync_lag_samples WHERE id=?").get(s.late.id) as { b: string }).b;
    } finally {
      l.close();
    }
  })()), "ordinary");
  const r = (await buildReport(s.root, { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7, lag: true, stateDir: s.stateDir, minLagSamples: 1 }))!;
  assert.equal(r.lag!.eligibleSamples, 1);
  assert.deepEqual(r.lag!.excluded, { range: 3 });
  assert.equal(r.lag!.ordinaryFirstSeenHours.max, 71, "start 2026-11-02T15:00Z, first seen 2026-11-05T14:00Z");
  assert.equal(r.lag!.impliedOverlapDays, 6, "2 × 71 h = 5.9 days, rounded up");
  assert.deepEqual(walk(s.root).filter((f) => STATE_FILE.test(f)), [], "nothing local in the synced archive");
});

// --- Codex review of 5beab9e: symlinked atomic-write temp files --------------------

test("[codex 5beab9e F1] (a) a symlinked archive.json.tmp (live or dangling) into the synced archive: the first acquire fails closed, the target is byte-for-byte unchanged, doctor fails", () => {
  for (const kind of ["live", "dangling"] as const) {
    const s = setup();
    const target = join(s.root, ".plaudport", "victim.json");
    mkdirSync(join(s.root, ".plaudport"), { recursive: true });
    const known = Buffer.from('{"known":"bytes"}\n');
    if (kind === "live") writeFileSync(target, known);
    mkdirSync(s.stateDir, { recursive: true });
    symlinkSync(target, join(s.stateDir, "archive.json.tmp"));
    assert.throws(() => ArchiveLock.tryAcquire(s.root, T, s.stateDir), StateDirError, kind);
    // Defence in depth: even called directly, the atomic write never follows the link.
    assert.throws(() => checkBinding(s.root, s.stateDir, { create: true }), StateDirError, kind);
    if (kind === "live") assert.deepEqual(readFileSync(target), known, "target unchanged, byte for byte");
    else assert.equal(existsSync(target), false, "dangling target not created");
    assert.equal(existsSync(join(s.stateDir, "archive.json")), false, "no archive.json");
    const d = runDoctor({ ...defaultDoctorEnv(s.cfg, () => true), home: s.home });
    assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail", kind);
  }
});

test("[codex 5beab9e F1] (b) a symlinked writer.json.tmp or writer.json: claim replacement fails closed, the target is unchanged, locks are released and a retry succeeds", async () => {
  for (const entry of ["writer.json.tmp", "writer.json"] as const) {
    const s = setup();
    await s.pull({ since: "2026-11-01" }, T); // claims the archive for s.stateDir
    const outside = join(s.home, "Documents", "victim.json");
    mkdirSync(join(s.home, "Documents"), { recursive: true });
    const known = Buffer.from('{"known":"bytes"}\n');
    writeFileSync(outside, known);
    const link = join(archiveStateDir(s.root), entry);
    const saved = entry === "writer.json" ? readFileSync(link) : null;
    rmSync(link, { force: true });
    symlinkSync(outside, link);
    const stateB = join(s.home, "state-b");
    assert.throws(() => claimArchive(s.root, stateB, T), StateDirError, entry);
    assert.deepEqual(readFileSync(outside), known, `${entry}: target unchanged, byte for byte`);
    const d = runDoctor({ ...defaultDoctorEnv(s.cfg, () => true), home: s.home });
    assert.equal(d.checks.find((c) => c.name === "Local state")?.status, "fail", entry);
    // Locks were released: after removing the link, the transfer succeeds in this process.
    rmSync(link);
    if (saved) writeFileSync(link, saved);
    const moved = claimArchive(s.root, stateB, T);
    assert.notEqual(moved, "busy", `${entry}: retry succeeds`);
    assert.deepEqual(readFileSync(outside), known);
  }
});

test("[codex 5beab9e F1] (c) leftover REGULAR temp files (crash debris) are still replaced atomically", async () => {
  const s = setup();
  // archive.json.tmp in the state dir, before the first acquire binds it
  mkdirSync(s.stateDir, { recursive: true });
  writeFileSync(join(s.stateDir, "archive.json.tmp"), "half-written");
  await s.pull({ since: "2026-11-01" }, T);
  assert.equal(JSON.parse(readFileSync(join(s.stateDir, "archive.json"), "utf8")).schema, 1);
  assert.equal(existsSync(join(s.stateDir, "archive.json.tmp")), false);
  // writer.json.tmp before a claim transfer
  writeFileSync(join(archiveStateDir(s.root), "writer.json.tmp"), "half-written");
  const moved = claimArchive(s.root, join(s.home, "state-b"), T);
  assert.ok(moved !== "busy" && moved.claim.writerId);
  assert.equal(existsSync(join(archiveStateDir(s.root), "writer.json.tmp")), false);
  // manifest.json.tmp next to a recording's manifest
  const lock = ArchiveLock.tryAcquire(s.root, T, join(s.home, "state-b"))!;
  try {
    const l = new Ledger(ledgerPath(s.root, s.stateDir), { readonly: true });
    const dir = absDir(s.root, (l.db.prepare("SELECT dir FROM recordings LIMIT 1").get() as { dir: string }).dir);
    l.close();
    const rr = readRecording(dir);
    assert.equal(rr.status, "ok");
    writeFileSync(join(dir, "manifest.json.tmp"), "half-written");
    const m = (rr as Extract<typeof rr, { status: "ok" }>).manifest;
    commitManifest(dir, { ...m, lastSeenAt: new Date(T.getTime() + H).toISOString() });
    assert.equal(existsSync(join(dir, "manifest.json.tmp")), false);
    const after = readRecording(dir);
    assert.equal(after.status === "ok" && after.manifest.lastSeenAt, new Date(T.getTime() + H).toISOString());
  } finally {
    lock.release();
  }
});

// --- Codex review of d1b6731: short writes ----------------------------------------

/**
 * Run `fn` with `fs.writeSync` replaced (ESM named imports see it via
 * syncBuiltinESMExports). `behavior` gets each call normalised to
 * (fd, buffer, offset, length) and the real writeSync. Always restored.
 */
function withWriteSync<T>(
  behavior: (fd: number, buf: Buffer, off: number, len: number, real: typeof fs.writeSync) => number,
  fn: () => T,
): T {
  const real = fs.writeSync;
  fs.writeSync = ((fd: number, a: Buffer | string, b?: number, c?: number) => {
    const buf = typeof a === "string" ? Buffer.from(a) : a;
    const off = typeof a !== "string" && typeof b === "number" ? b : 0;
    const len = typeof a !== "string" && typeof c === "number" ? c : buf.length - off;
    return behavior(fd, buf, off, len, real);
  }) as typeof fs.writeSync;
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    fs.writeSync = real;
    syncBuiltinESMExports();
  }
}

/**
 * For writes whose payload matches `only` (default: every write): the first
 * writes at most 3 bytes, every later one fails with ENOSPC. Other writes pass.
 */
const shortThenEnospc = (only: (payload: string) => boolean = () => true) => {
  let calls = 0;
  return (fd: number, buf: Buffer, off: number, len: number, real: typeof fs.writeSync) => {
    if (!only(buf.toString("utf8"))) return real(fd, buf, off, len);
    if (calls++ === 0) return real(fd, buf, off, Math.min(len, 3));
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
};

function recordingFixture() {
  const root = tempRoot("archive");
  const inp = initInput(1, T, "2026-11-04T09:00:00.000Z");
  const m = initRec(root, inp);
  const dir = absDir(root, inp.rel);
  return { root, dir, m, manifestPath: join(dir, "manifest.json") };
}

test("[codex d1b6731 F1] (a) a short write then ENOSPC during commitManifest throws and leaves the previous manifest byte-for-byte intact", () => {
  const { dir, m, manifestPath } = recordingFixture();
  const before = readFileSync(manifestPath);
  assert.throws(
    () => withWriteSync(shortThenEnospc(), () => commitManifest(dir, { ...m, lastSeenAt: new Date(T.getTime() + H).toISOString() })),
    (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC",
  );
  assert.deepEqual(readFileSync(manifestPath), before, "manifest.json unchanged, byte for byte");
  assert.equal(readRecording(dir).status, "ok", "and it still verifies");
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "no partial temp file left");
});

test("[codex d1b6731 F1] (b) a short write then ENOSPC while creating the first claim or the machine id links nothing into place", () => {
  // First claim (createClaimExclusive)
  const s = setup();
  const isClaim = (payload: string) => payload.includes('"writerId"');
  assert.throws(() => withWriteSync(shortThenEnospc(isClaim), () => ArchiveLock.tryAcquire(s.root, T, s.stateDir)), (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC");
  assert.equal(existsSync(join(archiveStateDir(s.root), "writer.json")), false, "no truncated claim");
  assert.deepEqual(readdirSync(archiveStateDir(s.root)).filter((n) => n.endsWith(".tmp")), []);
  const ok = ArchiveLock.tryAcquire(s.root, T, s.stateDir); // locks were released; a retry works
  assert.ok(ok);
  ok!.release();
  assert.equal(inspectClaim(s.root) !== null && inspectClaim(s.root) !== "unreadable", true);

  // Machine id (ensureMachineId)
  const dir = mkdtempSync(join(tmpdir(), "pp-mid-"));
  const p = join(dir, "machine-id");
  assert.throws(() => withWriteSync(shortThenEnospc(), () => ensureMachineId(p)), (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC");
  assert.equal(existsSync(p), false, "no truncated machine id");
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
  assert.match(ensureMachineId(p), /^[0-9a-f]{32}$/, "the next call succeeds");
});

test("[codex d1b6731 F1] (c) short writes that make progress (7 bytes per call) are completed: the manifest is written in full", () => {
  const { dir, m, manifestPath } = recordingFixture();
  const next = { ...m, lastSeenAt: new Date(T.getTime() + 2 * H).toISOString() };
  let calls = 0;
  withWriteSync((fd, buf, off, len, real) => (calls++, real(fd, buf, off, Math.min(len, 7))), () => commitManifest(dir, next));
  assert.ok(calls > 3, "the write really was split");
  assert.equal(readFileSync(manifestPath, "utf8"), JSON.stringify(next, null, 2) + "\n", "full payload, byte for byte");
  const rr = readRecording(dir);
  assert.equal(rr.status === "ok" && rr.manifest.lastSeenAt, next.lastSeenAt);
});

// --- Codex review of d785b2b: close failures ---------------------------------------

/** Replace fs.writeSync / fs.closeSync / fs.fsyncSync for the duration of `fn` (ESM-visible); always restored. */
function withFs<T>(
  patch: { writeSync?: typeof fs.writeSync; closeSync?: typeof fs.closeSync; fsyncSync?: typeof fs.fsyncSync },
  fn: () => T,
): T {
  const saved = { writeSync: fs.writeSync, closeSync: fs.closeSync, fsyncSync: fs.fsyncSync };
  Object.assign(fs, Object.fromEntries(Object.entries(patch).filter(([, v]) => v)));
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    Object.assign(fs, saved);
    syncBuiltinESMExports();
  }
}

const errno = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });

/** writeSync: first call writes ≤ 3 bytes, then ENOSPC. */
function shortWriteThenEnospc(): typeof fs.writeSync {
  const real = fs.writeSync;
  let calls = 0;
  return ((fd: number, a: Buffer, off?: number, len?: number) => {
    if (calls++ === 0) return real(fd, a, off ?? 0, Math.min(len ?? a.length - (off ?? 0), 3));
    throw errno("ENOSPC");
  }) as typeof fs.writeSync;
}

/** closeSync: really closes (close(2) releases the fd even when it reports an error), then throws EIO; counts calls per fd. */
function closeThenEio(calls: Map<number, number>): typeof fs.closeSync {
  const real = fs.closeSync;
  return ((fd: number) => {
    calls.set(fd, (calls.get(fd) ?? 0) + 1);
    real(fd);
    throw errno("EIO");
  }) as typeof fs.closeSync;
}

test("[codex d785b2b F1] (a) short write, ENOSPC, then EIO on close: ENOSPC surfaces and the partial file is removed (direct destination and manifest)", () => {
  // Direct destination (as run reports and gate/g3b.json use it)
  const dir = mkdtempSync(join(tmpdir(), "pp-close-"));
  const target = join(dir, "g3b.json");
  const closes = new Map<number, number>();
  assert.throws(
    () => withFs({ writeSync: shortWriteThenEnospc(), closeSync: closeThenEio(closes) }, () => writeExclusive(target, '{"kept":"url"}\n', 0o600)),
    (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC",
    "the write error, not the close error",
  );
  assert.equal(existsSync(target), false, "no 3-byte file left behind");
  assert.deepEqual([...closes.values()], [1], "closed exactly once");

  // Through commitManifest
  const { dir: rec, m, manifestPath } = recordingFixture();
  const before = readFileSync(manifestPath);
  assert.throws(
    () =>
      withFs({ writeSync: shortWriteThenEnospc(), closeSync: closeThenEio(new Map()) }, () =>
        commitManifest(rec, { ...m, lastSeenAt: new Date(T.getTime() + H).toISOString() }),
      ),
    (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC",
  );
  assert.deepEqual(readFileSync(manifestPath), before, "manifest.json unchanged, byte for byte");
  assert.equal(readRecording(rec).status, "ok");
  assert.deepEqual(readdirSync(rec).filter((n) => n.endsWith(".tmp")), [], "no partial temp file");
});

test("[codex d785b2b F1] (b) the write succeeds but close reports EIO: EIO surfaces, the file is removed, close is called once", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-close-"));
  const target = join(dir, "report.json");
  const closes = new Map<number, number>();
  assert.throws(
    () => withFs({ closeSync: closeThenEio(closes) }, () => writeExclusive(target, '{"run":"report"}\n', 0o600)),
    (e: unknown) => (e as NodeJS.ErrnoException).code === "EIO",
  );
  assert.equal(existsSync(target), false, "an unflushed file is not left behind");
  assert.deepEqual([...closes.values()], [1], "never double-closed");
});

test("[codex d785b2b F1] (c) fsyncFile: an fsync error is not masked by a close error, and the fd is closed once", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-close-"));
  const p = join(dir, "f");
  writeFileSync(p, "x");
  const closes = new Map<number, number>();
  assert.throws(
    () =>
      withFs(
        {
          fsyncSync: (() => {
            throw errno("ENOSPC");
          }) as typeof fs.fsyncSync,
          closeSync: closeThenEio(closes),
        },
        () => fsyncFile(p),
      ),
    (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOSPC",
  );
  assert.deepEqual([...closes.values()], [1]);
});
