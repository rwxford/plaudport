import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parsePipelineSettings, type PipelineConfig } from "./config.js";
import { absDir, ledgerPath, MANIFEST } from "./archive/layout.js";
import { ArchiveLock } from "./archive/lock.js";
import { initializeRecording, readRecording } from "./archive/revision.js";
import { Ledger } from "./ledger/db.js";
import { rebuildIndex, sweepArchive } from "./ledger/sweep.js";
import { writeDiscoveryState } from "./pull/discoveryState.js";
import { computeWindow, localYmd, runPull, type PullOptions } from "./pull/pull.js";
import { buildReport, LAG_MIN_ELIGIBLE_SAMPLES, renderReport } from "./report.js";
import { FakePlaud, fakeRecording, type FakeFixture } from "./testing/fakePlaud.js";
import { initInput, tempRoot } from "./testing/fixtures.js";

// Issue #13 (PRD §13 overlap calibration, FR1a, FR14c): `report --lag`
// recommends a window from ORDINARY-pull first-seen lag only, never from
// Plaud's created_at, and says "insufficient evidence" instead of guessing.

const H = 3_600_000;
const T = new Date("2026-11-05T12:00:00Z");
const base = { retryReportAfter: 3, overlapDays: 14, textTimeoutDays: 7 };

function harness(fixture: FakeFixture) {
  const fake = new FakePlaud(fixture);
  const root = tempRoot("archive");
  const parsed = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root });
  assert.ok(parsed.ok);
  const cfg = parsed.ok ? parsed.config : ({} as PipelineConfig);
  const pull = (opts: PullOptions, now: Date) =>
    runPull(opts, {
      cfg,
      openSource: () => fake.open(),
      isAllowedHost: (h) => h.startsWith("127.0.0.1"),
      now: () => now,
      rand: () => 0.5,
      log: () => {},
    });
  const manifest = (id: string) => {
    const l = new Ledger(ledgerPath(root), { readonly: true });
    try {
      const rr = readRecording(absDir(root, l.get(id)!.dir));
      assert.equal(rr.status, "ok");
      return (rr as Extract<typeof rr, { status: "ok" }>).manifest;
    } finally {
      l.close();
    }
  };
  /** `plaudport index rebuild`, as the CLI runs it; returns the derived-table diff. */
  const rebuild = () => {
    const lock = ArchiveLock.tryAcquire(root)!;
    const l = new Ledger(ledgerPath(root));
    try {
      const before = l.dumpDerived();
      rebuildIndex(root, l, lock);
      return { before, after: l.dumpDerived() };
    } finally {
      l.close();
      lock.release();
    }
  };
  return { fake, root, pull, manifest, rebuild };
}

test("[issue #13] created_at == start_at, missed by one ordinary pull and found by the next: the recommendation uses its first-seen lag", async () => {
  const early = fakeRecording(1, "2026-11-04T09:00:00");
  // Plaud 4.0 shape: created_at equals start_at although the recording synced late.
  const late = fakeRecording(2, "2026-11-03T09:00:00", { visibleFromRun: 3 });
  assert.equal(late.created_at, late.start_at);
  const h = harness({ recordings: [early, late] });

  await h.pull({ since: "2026-11-01" }, T); // run 1: a backfill
  await h.pull({}, new Date(T.getTime() + 1 * H)); // run 2: ordinary, `late` not yet in Plaud
  assert.throws(() => h.manifest(late.id));
  const { report } = await h.pull({}, new Date(T.getTime() + 2 * H)); // run 3: ordinary, finds it
  assert.equal(report.newIds, 1);
  assert.equal(h.manifest(late.id).firstSeenBy, "ordinary");
  assert.equal(h.manifest(early.id).firstSeenBy, "range");

  const r = (await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!;
  // first seen 2026-11-05T14:00Z − start 2026-11-03T09:00Z = 53 h → 2 × 53 h = 4.4 d → 5 days.
  assert.equal(r.lag!.ordinaryFirstSeenHours.max, 53);
  assert.equal(r.lag!.impliedOverlapDays, 5, "the old created_at-based readout gave 1 day here");
  assert.equal(r.lag!.evidence, "sufficient");
  assert.equal(r.lag!.eligibleSamples, 1);
  assert.deepEqual(r.lag!.excluded, { range: 1 });
  assert.equal(r.lag!.createdMinusStartHours.max, 0, "created_at carries no sync-lag signal here");
  const text = renderReport(r);
  assert.match(text, /recommended overlap \(2 × max, rounded up\): 5 day\(s\); configured 14 day\(s\)/);
  assert.match(text, /upper bound on sync lag; includes time between pulls/);
  assert.match(text, /diagnostic, not a sync-lag measure — Plaud created_at − start_at/);
});

test("[issue #13] backfill, resumed and legacy (unknown) samples never drive the recommendation; later runs do not reclassify a discovery", async () => {
  const anchor = fakeRecording(1, "2026-11-04T09:00:00");
  const recent = fakeRecording(2, "2026-11-05T06:00:00", { visibleFromRun: 2, audioFailures: 1 }); // ordinary, 7 h; audio retried later
  const resumed = fakeRecording(3, "2026-06-10T09:00:00", { visibleFromRun: 2 }); // only reachable via a resumed range
  const ancient = fakeRecording(4, "2026-03-01T09:00:00", { visibleFromRun: 3 }); // found by --all
  const h = harness({ recordings: [anchor, recent, resumed, ancient] });

  await h.pull({ since: "2026-11-01" }, T); // run 1: range
  // An earlier backfill listing that never finished: the next ordinary pull resumes its range.
  writeDiscoveryState(h.root, { schema: 1, coveredMaxStartAt: "2026-11-04T09:00:00.000Z", pending: { from: "2026-06-01", to: "2026-11-06" } });
  await h.pull({}, new Date(T.getTime() + 1 * H)); // run 2: ordinary + resumed
  await h.pull({ all: true }, new Date(T.getTime() + 2 * H)); // run 3: --all

  // A recording archived before provenance existed: its manifest has no firstSeenBy.
  const lock = ArchiveLock.tryAcquire(h.root)!;
  const legacy = initInput(9, new Date("2026-11-05T12:00:00Z"), "2026-01-05T09:00:00.000Z");
  initializeRecording(h.root, legacy);
  const mPath = join(absDir(h.root, legacy.rel), MANIFEST);
  const raw = JSON.parse(readFileSync(mPath, "utf8")) as Record<string, unknown>;
  delete raw.firstSeenBy;
  writeFileSync(mPath, JSON.stringify(raw, null, 2) + "\n");
  const l = new Ledger(ledgerPath(h.root));
  sweepArchive(h.root, l, lock, { now: T });
  l.close();
  lock.release();

  const kinds = () => [anchor, recent, resumed, ancient].map((x) => h.manifest(x.id).firstSeenBy);
  assert.deepEqual(kinds(), ["range", "ordinary", "resumed", "all"]);

  const check = async () => {
    const r = (await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!;
    assert.equal(r.lag!.eligibleSamples, 1);
    assert.equal(r.lag!.ordinaryFirstSeenHours.max, 7); // 06:00Z → 13:00Z
    assert.equal(r.lag!.impliedOverlapDays, 1, "the huge resumed/--all/legacy lags are excluded");
    assert.deepEqual(r.lag!.excluded, { range: 1, resumed: 1, all: 1, unknown: 1 });
    return r;
  };
  await check();

  // Later runs (a retry of the failed audio, --all, --reconcile) re-list everything
  // and rewrite manifests; the first-discovery provenance must survive all of them.
  await h.pull({}, new Date(T.getTime() + 26 * H)); // audio retry is due by now
  assert.equal(h.manifest(recent.id).states.audio.state, "audio_ok");
  await h.pull({ all: true }, new Date(T.getTime() + 27 * H));
  await h.pull({ reconcile: true }, new Date(T.getTime() + 28 * H));
  assert.deepEqual(kinds(), ["range", "ordinary", "resumed", "all"]);
  const legacyManifest = readRecording(absDir(h.root, legacy.rel));
  assert.equal(legacyManifest.status === "ok" && legacyManifest.manifest.firstSeenBy, null, "unknown stays unknown");
  await check();
});

test("[issue #13] too few eligible samples: 'insufficient evidence' in text and JSON, no number; index rebuild preserves samples and recommendation", async () => {
  const early = fakeRecording(1, "2026-11-04T09:00:00");
  const late = fakeRecording(2, "2026-11-03T09:00:00", { visibleFromRun: 2 });
  const h = harness({ recordings: [early, late] });
  await h.pull({ since: "2026-11-01" }, T);
  await h.pull({}, new Date(T.getTime() + 1 * H));

  const r = (await buildReport(h.root, { ...base, lag: true }))!;
  assert.equal(r.lag!.minEligibleSamples, LAG_MIN_ELIGIBLE_SAMPLES);
  assert.equal(r.lag!.eligibleSamples, 1);
  assert.equal(r.lag!.evidence, "insufficient");
  assert.equal(r.lag!.impliedOverlapDays, null);
  const json = JSON.parse(JSON.stringify(r)) as { lag: Record<string, unknown> };
  assert.equal(json.lag.impliedOverlapDays, null);
  assert.equal(json.lag.evidence, "insufficient");
  const text = renderReport(r);
  assert.match(text, new RegExp(`recommended overlap: insufficient evidence — 1 eligible sample\\(s\\), ${LAG_MIN_ELIGIBLE_SAMPLES} needed; configured 14 day\\(s\\)`));
  assert.doesNotMatch(text, /recommended overlap \(2 × max/);

  // G7 / FR14c: rebuilding the index from manifests alone reproduces the samples
  // (including their provenance) and therefore the same readout.
  const sufficient = (await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!;
  const { before, after } = h.rebuild();
  assert.equal(after, before);
  assert.match(after, /"first_seen_by":"ordinary"/);
  assert.deepEqual((await buildReport(h.root, { ...base, lag: true }))!.lag, r.lag);
  assert.deepEqual((await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!.lag, sufficient.lag);
  assert.equal(sufficient.lag!.impliedOverlapDays, 5); // first seen 52 h after start → 2 × 52 h = 4.3 d → 5 d
});

test("[issue #13] a ledger from before provenance: report treats every sample as unknown; the next writer migrates and re-derives", async () => {
  const early = fakeRecording(1, "2026-11-04T09:00:00");
  const late = fakeRecording(2, "2026-11-03T09:00:00", { visibleFromRun: 2 });
  const h = harness({ recordings: [early, late] });
  await h.pull({ since: "2026-11-01" }, T);
  await h.pull({}, new Date(T.getTime() + 1 * H));
  const l = new Ledger(ledgerPath(h.root));
  l.db.exec("ALTER TABLE sync_lag_samples DROP COLUMN first_seen_by");
  l.close();
  const old = (await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!;
  assert.equal(old.lag!.impliedOverlapDays, null);
  assert.deepEqual(old.lag!.excluded, { unknown: 2 });
  h.rebuild(); // opening a writable ledger adds the column; the sweep re-derives it
  const now = (await buildReport(h.root, { ...base, lag: true, minLagSamples: 1 }))!;
  assert.deepEqual(now.lag!.excluded, { range: 1 });
  assert.equal(now.lag!.eligibleSamples, 1);
});

test("[codex 93c9f53] local-day boundary: a recording outside the ordinary window in local time is 'resumed', not the 20th eligible sample", async () => {
  const prevTZ = process.env.TZ;
  process.env.TZ = "America/Los_Angeles"; // inherited by the fake MCP child, like the real one
  try {
    const coveredMax = "2026-11-01T10:00:00.000Z";
    assert.equal(computeWindow({}, coveredMax, 14, T).from, "2026-10-17", "ordinary window starts October 17");
    // 19 recordings inside the ordinary window (local days Oct 20…Nov 4).
    const ordinary = Array.from({ length: 19 }, (_, i) =>
      fakeRecording(10 + i, new Date(Date.parse("2026-10-20T18:00:00Z") + i * 20 * H).toISOString().slice(0, 19)),
    );
    // October 17 in UTC but October 16 in Los Angeles: before the ordinary
    // window, so the MCP lists it only because a pending range is resumed.
    const target = fakeRecording(99, "2026-10-17T00:30:00");
    assert.equal(localYmd("2026-10-17T00:30:00.000Z"), "2026-10-16");
    const h = harness({ recordings: [...ordinary, target] });
    mkdirSync(join(h.root, ".plaudport"), { recursive: true });
    writeDiscoveryState(h.root, { schema: 1, coveredMaxStartAt: coveredMax, pending: { from: "2026-10-01", to: "2026-11-06" } });

    const { report } = await h.pull({}, T); // ordinary pull, widened by the pending range
    assert.equal(report.newIds, 20);
    assert.equal(h.manifest(target.id).firstSeenBy, "resumed");
    assert.ok(ordinary.every((x) => h.manifest(x.id).firstSeenBy === "ordinary"));

    const r = (await buildReport(h.root, { ...base, lag: true }))!; // production threshold
    assert.equal(r.lag!.minEligibleSamples, LAG_MIN_ELIGIBLE_SAMPLES);
    assert.equal(LAG_MIN_ELIGIBLE_SAMPLES, 20);
    assert.equal(r.lag!.eligibleSamples, 19, "the resumed recording must not become the 20th eligible sample");
    assert.deepEqual(r.lag!.excluded, { resumed: 1 });
    assert.equal(r.lag!.evidence, "insufficient");
    assert.match(renderReport(r), /recommended overlap: insufficient evidence — 19 eligible sample\(s\), 20 needed/);
    const json = JSON.parse(JSON.stringify(r)) as { lag: { impliedOverlapDays: unknown } };
    assert.equal(json.lag.impliedOverlapDays, null);
  } finally {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
  }
});
