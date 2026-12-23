import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parsePipelineSettings, type PipelineConfig } from "../config.js";
import { SimulatedCrash, setFsHook } from "../archive/fsx.js";
import { absDir, ledgerPath } from "../archive/layout.js";
import { ArchiveLock } from "../archive/lock.js";
import { readRecording } from "../archive/revision.js";
import { Ledger } from "../ledger/db.js";
import { FakePlaud, fakeRecording, fullArtifacts, type FakeFixture } from "../testing/fakePlaud.js";
import { tempRoot } from "../testing/fixtures.js";
import { computeWindow, discoveryKind, EXIT, runPull, type PullOptions } from "./pull.js";

// P0-PLAN T7 + T8 (FR1, FR1a–d, FR3; C1, C2, C6, R2-2, R2-3, R3-2) on the fake server.

const DAY = 86_400_000;
const T = new Date("2026-11-05T12:00:00Z");

function harness(fixture: FakeFixture, cfgOver: Partial<PipelineConfig> = {}) {
  const fake = new FakePlaud(fixture);
  const root = tempRoot("archive");
  const parsed = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root });
  assert.ok(parsed.ok);
  const cfg = { ...(parsed.ok ? parsed.config : ({} as PipelineConfig)), ...cfgOver };
  const lines: string[] = [];
  const pull = (opts: PullOptions = {}, now: Date = T) =>
    runPull(opts, {
      cfg,
      openSource: () => fake.open(),
      isAllowedHost: (h) => h.startsWith("127.0.0.1"),
      now: () => now,
      rand: () => 0.5,
      log: (l) => lines.push(l),
    });
  const ledger = () => new Ledger(ledgerPath(root), { readonly: true });
  const row = (id: string) => {
    const l = ledger();
    try {
      return { row: l.get(id), arts: l.artifacts(id) };
    } finally {
      l.close();
    }
  };
  const manifest = (id: string) => {
    const r = row(id).row!;
    const rr = readRecording(absDir(root, r.dir));
    assert.equal(rr.status, "ok");
    return { dir: absDir(root, r.dir), ...(rr as Extract<typeof rr, { status: "ok" }>) };
  };
  return { fake, root, cfg, pull, row, manifest, lines };
}

function fakeAudioSha(id: string): string {
  const chunks = [Buffer.from("ID3")];
  let h = Buffer.from(id);
  for (let i = 0; i < 64; i++) chunks.push((h = createHash("sha256").update(h).digest()));
  return createHash("sha256").update(Buffer.concat(chunks)).digest("hex");
}

test("window: overlap from the newest known recording, --since/--until, --all", () => {
  assert.deepEqual(computeWindow({}, null, 14, T), { from: "2026-10-22", to: "2026-11-06" });
  assert.deepEqual(computeWindow({}, "2026-11-01T10:00:00.000Z", 14, T), { from: "2026-10-17", to: "2026-11-06" });
  assert.deepEqual(computeWindow({ since: "2026-10-15", until: "2026-10-15" }, null, 14, T), { from: "2026-10-15", to: "2026-10-15" });
  assert.deepEqual(computeWindow({ all: true }, "2026-11-01T10:00:00.000Z", 14, T), { from: "1970-01-01", to: "2026-11-06" });
  assert.equal(computeWindow({ reconcile: true }, null, 14, T).from, "1970-01-01");
});

test("discovery kind (issue #13): only a plain pull inside its own overlap window is 'ordinary'", () => {
  const base = "2026-11-01T10:00:00.000Z"; // ordinary window from 2026-10-17
  // The boundary is a LOCAL day (the pinned MCP's reading of the window), so the
  // fixtures are local midnight and the second before it — true in any TZ
  // (Codex review of a21f8b4: UTC midnight is still Oct 16 in New York).
  const localMidnight = new Date(2026, 9, 17, 0, 0, 0).toISOString();
  const justBefore = new Date(2026, 9, 16, 23, 59, 59).toISOString();
  assert.equal(discoveryKind({}, base, 14, T)(localMidnight), "ordinary");
  assert.equal(discoveryKind({}, base, 14, T)(justBefore), "resumed");
  assert.equal(discoveryKind({}, null, 14, T)("2026-11-04T09:00:00.000Z"), "initial");
  assert.equal(discoveryKind({ since: "2026-11-01" }, base, 14, T)("2026-11-04T09:00:00.000Z"), "range");
  assert.equal(discoveryKind({ until: "2026-11-04" }, base, 14, T)("2026-11-04T09:00:00.000Z"), "range");
  assert.equal(discoveryKind({ all: true }, base, 14, T)("2026-11-04T09:00:00.000Z"), "all");
  assert.equal(discoveryKind({ reconcile: true, since: "2026-11-01" }, base, 14, T)("2026-11-04T09:00:00.000Z"), "reconcile");
});

test("first pull archives audio (sha256 verified) and every Plaud artifact; empty highlights resolve absent", async () => {
  const recs = [1, 2, 3].map((n) => fakeRecording(n, `2026-11-0${n}T09:00:00`));
  recs[2]!.artifacts = { ...fullArtifacts(), highlights: { items: [{ time: 12000 }] } }; // FR3: a pressed button
  const h = harness({ recordings: recs });
  const { exitCode, report } = await h.pull({ since: "2026-11-01" });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(report.newIds, 3);
  assert.equal(report.audio.ok, 3);
  for (const r of recs) {
    const { row, arts } = h.row(r.id);
    assert.equal(row?.audio_state, "audio_ok");
    assert.equal(row?.audio_sha256, fakeAudioSha(r.id));
    const m = h.manifest(r.id);
    assert.equal(createHash("sha256").update(readFileSync(join(m.dir, "audio.mp3"))).digest("hex"), row?.audio_sha256);
    assert.equal(row?.text_bundle_state, "plaud_text_ok");
    assert.equal(arts.transcript, "present");
    assert.equal(arts.note, "present");
    assert.ok(m.rev.artifacts["plaud/transcript.json"]);
  }
  assert.equal(h.row(recs[0]!.id).arts.highlights, "absent", "an empty highlights block is a legitimate absent");
  const hl = h.manifest(recs[2]!.id);
  assert.equal(h.row(recs[2]!.id).arts.highlights, "present");
  assert.deepEqual(JSON.parse(readFileSync(join(hl.dir, hl.rev.rev, "plaud", "highlights.json"), "utf8")), [{ time: 12000 }]);
  // Redaction: the run log carries counts, never ids or titles.
  assert.ok(h.lines.every((l) => !/of_fake|Synthetic/.test(l)));
  const reportFile = readdirSync(join(h.root, ".plaudport", "reports"))[0]!;
  assert.doesNotMatch(readFileSync(join(h.root, ".plaudport", "reports", reportFile), "utf8"), /of_fake|Synthetic/);
});

test("a late-synced recording is discovered by the overlap window (FR1a)", async () => {
  const early = fakeRecording(1, "2026-11-04T09:00:00");
  const late = fakeRecording(2, "2026-10-28T09:00:00", { visibleFromRun: 2, created_at: "2026-11-05T08:00:00" });
  const h = harness({ recordings: [early, late] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(late.id).row, undefined);
  const { report } = await h.pull({}, new Date(T.getTime() + 3600_000)); // ordinary run, no --since
  assert.equal(report.newIds, 1);
  assert.equal(h.row(late.id).row?.audio_state, "audio_ok");
  const lag = h.row(late.id).row!;
  assert.ok(Date.parse(lag.first_seen_at) - Date.parse(lag.start_at) > 12 * 3600_000);
  assert.equal(h.manifest(late.id).manifest.firstSeenBy, "ordinary");
  assert.equal(h.manifest(early.id).manifest.firstSeenBy, "range");
});

test("a failed download is retried by id on a later run (FR1c)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { audioFailures: 1 });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(r.id).row?.audio_state, "audio_failed");
  assert.equal(h.row(r.id).row?.audio_attempts, 1);
  assert.equal(h.row(r.id).row?.audio_last_error, "http_500");
  // Not due yet: skipped.
  const early = await h.pull({}, new Date(T.getTime() + 60_000));
  assert.equal(early.report.audio.attempted, 0);
  const later = await h.pull({}, new Date(T.getTime() + DAY));
  assert.equal(later.report.audio.ok, 1);
  assert.equal(h.row(r.id).row?.audio_state, "audio_ok");
});

test("an expired presigned URL (S3 403) is re-fetched without counting an attempt (FR1c, G3a)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00");
  const h = harness({ recordings: [r], expireFirstUrls: 1 });
  const { report } = await h.pull({ since: "2026-11-01" });
  assert.equal(report.audio.urlRefreshed, 1);
  assert.equal(h.row(r.id).row?.audio_state, "audio_ok");
  assert.equal(h.row(r.id).row?.audio_attempts, 0);
});

test("PLAUDPORT_DEBUG_URL_AGE_HOURS=25 forces the proactive refresh; attempts stay 0 (G3a)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00");
  const h = harness({ recordings: [r] }, { debugUrlAgeHours: 25 });
  const { report } = await h.pull({ since: "2026-11-01" });
  assert.equal(report.audio.urlRefreshed, 1);
  assert.equal(h.row(r.id).row?.audio_attempts, 0);
  assert.equal(h.row(r.id).row?.audio_state, "audio_ok");
});

for (const [label, crashOn, expectDirAfterCrash] of [
  ["after the dir is created (empty init)", (p: string, op: string) => op === "write" && p.endsWith("meta.json.tmp"), true],
  ["after meta.json, before the manifest", (p: string, op: string) => op === "write" && p.endsWith("manifest.json.tmp"), true],
] as const) {
  test(`a crash ${label} is recovered by an ORDINARY pull (R3-2)`, async () => {
    const r = fakeRecording(1, "2026-11-04T09:00:00");
    const h = harness({ recordings: [r] });
    let fired = false;
    setFsHook((op) => {
      if (!fired && crashOn(op.path, op.op)) {
        fired = true;
        throw new SimulatedCrash(op);
      }
    });
    try {
      const first = await h.pull({ since: "2026-11-01" });
      assert.equal(first.exitCode, EXIT.error);
    } finally {
      setFsHook(null);
    }
    assert.equal(existsSync(join(h.root, "2026", "11", r.id)), expectDirAfterCrash);
    const second = await h.pull({ since: "2026-11-01" });
    assert.equal(second.exitCode, EXIT.ok);
    assert.equal(h.row(r.id).row?.audio_state, "audio_ok");
    assert.deepEqual(readdirSync(join(h.root, "2026", "11")), [r.id], "no duplicate directory");
  });
}

test("a manifest committed but missing from the ledger is ADOPTED, never re-initialized (R2-3)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } } });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  const before = h.manifest(r.id);
  assert.equal(before.manifest.current.rev, "rev-0003");
  // Lose the ledger entirely (crash after manifest commit, before the UPSERT).
  const l = new Ledger(ledgerPath(h.root));
  l.remove(r.id);
  l.close();
  await h.pull({ since: "2026-11-01" }, new Date(T.getTime() + 3600_000));
  const after = h.manifest(r.id);
  assert.equal(after.manifest.firstSeenAt, before.manifest.firstSeenAt, "not re-initialized");
  assert.equal(after.manifest.current.rev, "rev-0004", "the later note revision was added on top, nothing overwritten");
  assert.ok(after.manifest.history.some((e) => e.rev === "rev-0003"));
});

test("staggered artifacts are each collected, each adding a revision (C2)", async () => {
  const a = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { ...fullArtifacts(), transcript: { after: 0, items: [{ c: "t" }] }, note: { after: 1, items: [{ data_content: "n" }] }, polish: null, outline: null },
  });
  const b = fakeRecording(2, "2026-11-04T10:00:00", {
    artifacts: { ...fullArtifacts(), transcript: { after: 1, items: [{ c: "t" }] }, note: { after: 0, items: [{ data_content: "n" }] }, polish: null, outline: null },
  });
  const h = harness({ recordings: [a, b] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(a.id).arts.transcript, "present");
  assert.equal(h.row(a.id).arts.note, "pending");
  assert.equal(h.row(b.id).arts.note, "present");
  assert.equal(h.row(b.id).arts.transcript, "pending");
  await h.pull({}, new Date(T.getTime() + 3600_000));
  for (const r of [a, b]) {
    const m = h.manifest(r.id);
    assert.equal(m.manifest.current.rev, "rev-0004");
    assert.ok(m.rev.artifacts["plaud/transcript.json"] && m.rev.artifacts["plaud/note.json"], "both carried in the latest revision");
    assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_pending", "polish/outline still pending until age-out");
  }
});

test("a bundle first revisited AFTER its deadline resolves absent without fetching (R2-2)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { ...fullArtifacts(), note: { after: 1000, items: [{ data_content: "n" }] } },
  });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(r.id).arts.note, "pending");
  const checksBefore = h.fake.state().checks[`${r.id}:note`];
  await h.pull({}, new Date(T.getTime() + 8 * DAY));
  assert.equal(h.fake.state().checks[`${r.id}:note`], checksBefore, "no fetch past the deadline");
  assert.equal(h.row(r.id).arts.note, "absent");
  assert.equal(h.row(r.id).arts.transcript, "present");
  assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_ok");
});

test("a transcript-less recording lands plaud_text_pending and later resolves (G4 on the fake)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { transcript: { after: 1, items: [{ c: "t" }] }, polish: { after: 1, items: [{ c: "p" }] }, outline: { after: 1, items: [{ o: 1 }] }, highlights: { after: 1, items: [] }, note: { after: 1, items: [{ data_content: "n" }] } },
  });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_pending");
  await h.pull({}, new Date(T.getTime() + 600_000));
  assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_ok");
});

test("--recheck-text reopens absent artifacts", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), outline: { after: 1, items: [{ o: 1 }] } } });
  const h = harness({ recordings: [r] }, { textTimeoutDays: 1 });
  await h.pull({ since: "2026-11-01" });
  await h.pull({}, new Date(T.getTime() + 2 * DAY));
  assert.equal(h.row(r.id).arts.outline, "absent");
  await h.pull({ recheckText: "all" }, new Date(T.getTime() + 2 * DAY + 60_000));
  assert.equal(h.row(r.id).arts.outline, "present");
});

test("--dry-run lists and counts but writes nothing; --until bounds the window to one day", async () => {
  const recs = [fakeRecording(1, "2026-10-14T09:00:00"), fakeRecording(2, "2026-10-15T09:00:00"), fakeRecording(3, "2026-10-15T20:00:00"), fakeRecording(4, "2026-10-16T09:00:00")];
  const h = harness({ recordings: recs });
  const { report, exitCode } = await h.pull({ since: "2026-10-15", until: "2026-10-15", dryRun: true });
  assert.equal(exitCode, EXIT.ok);
  assert.equal(report.listed, 2);
  assert.equal(report.newIds, 2);
  assert.equal(existsSync(join(h.root, ".plaudport")), false, "no lock, no ledger, no report");
  assert.deepEqual(readdirSync(h.root), []);
});

test("--reconcile: a recording outside every window is a logged defect (exit 2), then archived (FR1d)", async () => {
  const recent = fakeRecording(1, "2026-11-04T09:00:00");
  const old = fakeRecording(2, "2025-03-01T09:00:00", { visibleFromRun: 2 });
  const h = harness({ recordings: [recent, old] });
  await h.pull({ since: "2026-11-01" });
  const normal = await h.pull({}, new Date(T.getTime() + 3600_000));
  assert.equal(normal.report.newIds, 0, "an ordinary pull cannot see it");
  const rec = await h.pull({ reconcile: true }, new Date(T.getTime() + 7200_000));
  assert.equal(rec.exitCode, EXIT.defects);
  assert.equal(rec.report.defects, 1);
  assert.ok(h.lines.some((l) => /discovery defect/.test(l)));
  assert.equal(h.row(old.id).row?.audio_state, "audio_ok");
  const l = new Ledger(ledgerPath(h.root), { readonly: true });
  assert.equal((l.db.prepare("SELECT COUNT(*) n FROM defects").get() as { n: number }).n, 1);
  l.close();
  const again = await h.pull({ reconcile: true }, new Date(T.getTime() + 9000_000));
  assert.equal(again.exitCode, EXIT.ok);
  assert.equal(again.report.defects, 0);
});

test("archive busy → exit 3; auth failure → exit 4 with the login instruction", async () => {
  const h = harness({ recordings: [fakeRecording(1, "2026-11-04T09:00:00")] });
  const lock = ArchiveLock.tryAcquire(h.root)!;
  const busy = await h.pull({ since: "2026-11-01" });
  assert.equal(busy.exitCode, EXIT.busy);
  lock.release();

  h.fake.set({ auth: "logged_out", recordings: [] });
  const auth = await h.pull({ since: "2026-11-01" });
  assert.equal(auth.exitCode, EXIT.auth);
  assert.match(auth.report.note ?? "", /plaudport login/);
});

test("> 500 recordings: --all pages through everything", async () => {
  const h = harness({ generate: { count: 520, from: "2025-06-01", perDay: 4 } });
  const { report } = await h.pull({ all: true, dryRun: true });
  assert.equal(report.listed, 520);
  assert.equal(report.pages, 6);
});

// --- CLI argument parsing ---------------------------------------------------------
import { parsePullArgs } from "../pullCli.js";

test("pull args", () => {
  assert.deepEqual(parsePullArgs(["--since", "2026-10-15", "--until", "2026-10-15", "--dry-run"]), { since: "2026-10-15", until: "2026-10-15", dryRun: true });
  assert.deepEqual(parsePullArgs(["--all"]), { all: true });
  assert.deepEqual(parsePullArgs(["--recheck-text", "of_a", "of_b"]), { recheckText: ["of_a", "of_b"] });
  assert.deepEqual(parsePullArgs(["--recheck-text", "--all"]), { recheckText: "all" });
  assert.throws(() => parsePullArgs(["--since", "15/10/2026"]));
  assert.throws(() => parsePullArgs(["--since", "2026-10-16", "--until", "2026-10-15"]));
  assert.throws(() => parsePullArgs(["--recheck-text"]));
  assert.throws(() => parsePullArgs(["--bogus"]));
});

// --- Codex review of df9e081: regression tests ---------------------------------------
import { observe } from "./pull.js";
import { rebuildIndex } from "../ledger/sweep.js";
import { writeFileSync as writeFile } from "node:fs";

test("[review 1] a capped text check rotates through the backlog; nothing ages out unchecked", async () => {
  const never = { after: 1000, items: [{ o: 1 }] };
  const a = fakeRecording(1, "2026-11-02T09:00:00", { artifacts: { ...fullArtifacts(), outline: never } });
  const b = fakeRecording(2, "2026-11-03T09:00:00", { artifacts: { ...fullArtifacts(), outline: never } });
  const h = harness({ recordings: [a, b] }, { textChecksPerRun: 1 });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(a.id).arts.transcript, "present", "first run checks the never-checked oldest");
  assert.equal(h.row(b.id).arts.transcript, "pending");
  // Next run is already past the deadline: A ages out for free, B gets its first check.
  await h.pull({}, new Date(T.getTime() + 8 * DAY));
  assert.equal(h.row(b.id).arts.transcript, "present", "B was checked before anything was declared absent");
  assert.equal(h.row(b.id).arts.outline, "absent", "after its one check, B's still-pending artifacts age out");
  assert.equal(h.row(a.id).arts.outline, "absent");
  assert.equal(h.row(a.id).arts.transcript, "present");
});

test("[review 2] after a revision fallback, artifacts only the bad revision held are re-fetched, not dropped", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } } });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  const m1 = h.manifest(r.id);
  assert.equal(m1.manifest.current.rev, "rev-0003");
  writeFile(join(m1.dir, "rev-0003", "plaud", "transcript.json"), "tampered");
  await h.pull({}, new Date(T.getTime() + 3600_000));
  const m2 = h.manifest(r.id);
  assert.equal(m2.fellBack, false);
  for (const f of ["plaud/transcript.json", "plaud/note.json"]) assert.ok(m2.rev.artifacts[f], `${f} in the new verified revision`);
  assert.equal(h.row(r.id).arts.transcript, "present");
  assert.equal(h.row(r.id).arts.note, "present");
});

test("[review 2] index rebuild reopens a present artifact whose revision no longer verifies", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } } });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  await h.pull({}, new Date(T.getTime() + 3600_000)); // rev-0003 carries transcript + note
  const m = h.manifest(r.id);
  writeFile(join(m.dir, m.manifest.current.rev, "plaud", "note.json"), "tampered");
  const lock = ArchiveLock.tryAcquire(h.root)!;
  const l = new Ledger(ledgerPath(h.root));
  const res = rebuildIndex(h.root, l, lock, new Date(T.getTime() + 7200_000));
  l.close();
  lock.release();
  assert.equal(res.fellBack.length, 1);
  assert.equal(h.row(r.id).arts.note, "pending", "the note is reopened, not left present with no file");
  assert.equal(h.row(r.id).arts.transcript, "present", "the fallback revision still holds the transcript");
  assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_pending");
  await h.pull({}, new Date(T.getTime() + 3 * 3600_000));
  assert.ok(h.manifest(r.id).rev.artifacts["plaud/note.json"], "and fetched again on the next pull");
});

test("[review 3] note metadata without a usable body (or a failed link load) stays pending", () => {
  const t = (note: unknown[] | null) => observe({ transcript: [], note });
  assert.equal(t([{ data_type: "auto_sum_note", data_content: null, data_content_error: "fetch failed" }]).note, false);
  assert.equal(t([{ data_type: "auto_sum_note", data_content: "" }]).note, false);
  assert.equal(t([{ data_type: "auto_sum_note" }]).note, false);
  assert.equal(t([{ data_type: "auto_sum_note", data_content: { nested: true } }]).note, false);
  assert.equal(t([{ data_type: "x", data_content: null }, { data_type: "auto_sum_note", data_content: "summary" }]).note, true);
  assert.equal(t(["plain text note"]).note, true);
  assert.equal(t(null).note, false);
});

test("[review 4] signed links never reach the archive", async () => {
  const signed = "https://bucket.s3.us-west-2.amazonaws.com/n.json?X-Amz-Algorithm=AWS4&X-Amz-Signature=deadbeef";
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: {
      ...fullArtifacts(),
      note: { items: [{ data_type: "auto_sum_note", data_content: "summary", data_link: signed }] },
      outline: { items: [{ topic: "t", attachment: signed }] },
    },
  });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  const m = h.manifest(r.id);
  const note = readFileSync(join(m.dir, m.rev.rev, "plaud", "note.json"), "utf8");
  assert.match(note, /summary/);
  for (const f of Object.keys(m.rev.artifacts)) {
    assert.doesNotMatch(readFileSync(join(m.dir, m.rev.rev, ...f.split("/")), "utf8"), /X-Amz-Signature|deadbeef/, f);
  }
});

test("[re-review] a persistently failing text fetch cannot monopolize the cap, and never ages anything out", async () => {
  const a = fakeRecording(1, "2026-11-02T09:00:00", { textError: true });
  const b = fakeRecording(2, "2026-11-03T09:00:00", { artifacts: { ...fullArtifacts(), outline: { after: 1000, items: [{ o: 1 }] } } });
  const h = harness({ recordings: [a, b] }, { textChecksPerRun: 1 });
  const r1 = await h.pull({ since: "2026-11-01" });
  assert.equal(r1.report.text.errors, 1, "run 1 attempts the older recording, which fails");
  assert.equal(h.row(b.id).arts.transcript, "pending");
  await h.pull({}, new Date(T.getTime() + 3600_000));
  assert.equal(h.row(b.id).arts.transcript, "present", "run 2 rotates to the next recording");
  const r3 = await h.pull({}, new Date(T.getTime() + 7200_000));
  assert.equal(r3.report.text.errors, 1, "run 3 retries the failing one");
  // Past the deadline, failed attempts are not checks: nothing of A ages out.
  await h.pull({}, new Date(T.getTime() + 9 * DAY));
  await h.pull({}, new Date(T.getTime() + 9 * DAY + 3600_000));
  assert.equal(h.row(a.id).arts.transcript, "pending");
  assert.equal(h.row(a.id).arts.note, "pending");
  assert.equal(h.row(b.id).arts.outline, "absent", "B, checked before, does age out");
});

test("--dry-run census: distinct, duplicates across pages, per-year counts, field names only", async () => {
  const recs = Array.from({ length: 150 }, (_, i) =>
    fakeRecording(i + 1, `${i < 20 ? 2025 : 2026}-0${1 + (i % 9)}-1${i % 10}T09:00:00`, { is_team_file: i % 10 === 0 }),
  );
  const h = harness({ recordings: recs });
  const { report } = await h.pull({ all: true, dryRun: true });
  assert.equal(report.listed, 150);
  assert.equal(report.census?.distinct, 150);
  assert.equal(report.census?.duplicates, 0);
  assert.deepEqual(report.census?.byYear, { "2025": 20, "2026": 130 });
  assert.equal(report.census?.fields.id, 150);
  assert.deepEqual(report.census?.flags.is_team_file, { true: 15, false: 135 });
  assert.equal(Object.values(report.census?.byMonth ?? {}).reduce((a, b) => a + b, 0), 150);
  assert.ok(h.lines.some((l) => /is_team_file: true 15 · false 135/.test(l)));
  assert.ok(h.lines.some((l) => /distinct recordings: 150 · duplicates across pages: 0/.test(l)));
  assert.ok(h.lines.every((l) => !/of_fake|Synthetic/.test(l)), "census output carries no ids or titles");
});

test("a host refused by the allowlist is retried on the very next run, not after backoff", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00");
  const fake = new FakePlaud({ recordings: [r] });
  const root = tempRoot("archive");
  const p = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root });
  const cfg = (p.ok ? p.config : null) as PipelineConfig;
  let allow = false;
  const run = (at: Date) =>
    runPull({ since: "2026-11-01" }, { cfg, openSource: () => fake.open(), isAllowedHost: () => allow, now: () => at, rand: () => 0.5, log: () => {} });
  const first = await run(T);
  assert.equal(first.report.audio.failed, 1);
  assert.deepEqual(first.report.blockedHosts, ["127.0.0.1"]);
  allow = true; // the owner adds the host
  const second = await run(new Date(T.getTime() + 60_000)); // one minute later
  assert.equal(second.report.audio.ok, 1, "retried immediately");
});

test("re-checks fetch only the still-pending artifacts (one call for highlights alone)", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { ...fullArtifacts(), highlights: { after: 1000, items: [{ t: 1 }] } }, // never arrives
  });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(r.id).arts.highlights, "pending");
  const before = h.fake.state().calls;
  await h.pull({}, new Date(T.getTime() + 3600_000));
  const after = h.fake.state().calls;
  assert.equal((after.get_transcript ?? 0) - (before.get_transcript ?? 0), 1, "one get_transcript (mark_memo only)");
  assert.equal((after.get_note ?? 0) - (before.get_note ?? 0), 0, "no get_note: the note is already present");
});

// --- private review of 95fcf41 ---------------------------------------------------------

test("[private 2] an ordinary pull reopens an artifact lost to a revision fallback, even on a resolved bundle", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } },
  });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  await h.pull({}, new Date(T.getTime() + 3600_000)); // note arrives: rev-0003, bundle resolved
  assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_ok");
  const m = h.manifest(r.id);
  // Corrupt only the newest revision's note; the manifest is unchanged, so the
  // startup sweep's fast path does not re-verify it — discovery must.
  writeFile(join(m.dir, m.manifest.current.rev, "plaud", "note.json"), "tampered");
  await h.pull({}, new Date(T.getTime() + 2 * 3600_000));
  const after = h.manifest(r.id);
  assert.equal(after.fellBack, false, "a new verified revision was written");
  assert.ok(after.rev.artifacts["plaud/note.json"], "the note was fetched again");
  assert.equal(h.row(r.id).arts.note, "present");
});

test("[private 1] an interrupted listing does not move the next window past recordings it never reached", async () => {
  // 150 recordings, one per day: newest-first, page 1 holds the newest 100.
  const start = Date.UTC(2026, 5, 1);
  const recs = Array.from({ length: 150 }, (_, i) =>
    fakeRecording(i + 1, new Date(start + i * DAY).toISOString().replace(".000Z", "")),
  );
  const fake = new FakePlaud({ recordings: recs });
  const root = tempRoot("archive");
  const p = parsePipelineSettings({ PLAUDPORT_ARCHIVE_ROOT: root });
  const cfg = (p.ok ? p.config : null) as PipelineConfig;
  const at = new Date(start + 151 * DAY);
  let interrupt = true;
  const openSource = async () => {
    const s = await fake.open();
    const list = s.list.bind(s);
    s.list = async (w, pg) => {
      if (interrupt && pg.page === 2) throw new Error("connection lost mid-listing");
      return list(w, pg);
    };
    return s;
  };
  const deps = { cfg, openSource, isAllowedHost: (h: string) => h.startsWith("127.0.0.1"), rand: () => 0.5, log: () => {} };
  const first = await runPull({ all: true }, { ...deps, now: () => at });
  assert.equal(first.exitCode, EXIT.error, "the first pull was interrupted");
  const l1 = new Ledger(ledgerPath(root), { readonly: true });
  assert.equal(l1.count(), 100, "only the newest page was saved");
  l1.close();
  interrupt = false;
  const second = await runPull({}, { ...deps, now: () => new Date(at.getTime() + 3600_000) }); // an ORDINARY pull
  assert.equal(second.report.run.window?.from, "1970-01-01", "the unfinished --all window is resumed");
  const l2 = new Ledger(ledgerPath(root), { readonly: true });
  assert.equal(l2.count(), 150, "the 50 older recordings were discovered");
  l2.close();
  // Once a listing completes, the next ordinary window is the overlap again.
  const third = await runPull({}, { ...deps, now: () => new Date(at.getTime() + 7200_000) });
  assert.notEqual(third.report.run.window?.from, "1970-01-01");
});

import { afterComplete, withPending } from "./discoveryState.js";
import { plannedWindow } from "./pull.js";

test("discovery state: pending widens, completion advances coverage and clears only a covered pending range", () => {
  const s0 = { schema: 1 as const, coveredMaxStartAt: null, pending: null };
  const s1 = withPending(s0, { from: "1970-01-01", to: "2026-11-06" });
  assert.deepEqual(s1.pending, { from: "1970-01-01", to: "2026-11-06" });
  // A narrower completed listing does not clear a wider unfinished one.
  const s2 = afterComplete(withPending(s1, { from: "2026-10-20", to: "2026-11-06" }), { from: "2026-10-20", to: "2026-11-06" }, "2026-11-05T09:00:00.000Z");
  assert.deepEqual(s2.pending, { from: "1970-01-01", to: "2026-11-06" });
  assert.equal(s2.coveredMaxStartAt, "2026-11-05T09:00:00.000Z");
  const s3 = afterComplete(s2, { from: "1970-01-01", to: "2026-11-07" }, "2026-11-01T00:00:00.000Z");
  assert.equal(s3.pending, null, "a covering listing clears it");
  assert.equal(s3.coveredMaxStartAt, "2026-11-05T09:00:00.000Z", "coverage never moves backwards");
  // The planned window resumes an unfinished range unless the owner gave one.
  const resume = { schema: 1 as const, coveredMaxStartAt: "2026-11-05T09:00:00.000Z", pending: { from: "2026-01-01", to: "2026-11-06" } };
  assert.equal(plannedWindow({}, resume, null, 14, T).from, "2026-01-01");
  assert.equal(plannedWindow({ since: "2026-11-01" }, resume, null, 14, T).from, "2026-11-01");
  // No state file yet: fall back to the ledger's newest recording.
  assert.deepEqual(plannedWindow({}, null, "2026-11-01T10:00:00.000Z", 14, T), { from: "2026-10-17", to: "2026-11-06" });
});

test("--dry-run estimates disk for the rest from the archive's measured bytes per hour", async () => {
  const recs = [1, 2, 3].map((n) => fakeRecording(n, `2026-11-0${n}T09:00:00`, { duration: 3_600_000 }));
  const h = harness({ recordings: recs });
  const dry0 = await h.pull({ all: true, dryRun: true });
  assert.equal(dry0.report.census?.estimatedNewAudioBytes, null, "nothing archived yet: no estimate");
  assert.equal(dry0.report.census?.durationMs, 3 * 3_600_000);
  await h.pull({ since: "2026-11-01", until: "2026-11-01" }); // archive one hour of audio
  const bytes = h.row(recs[0]!.id).row!.audio_bytes!;
  const dry = await h.pull({ all: true, dryRun: true }, new Date(T.getTime() + 60_000));
  assert.equal(dry.report.census?.newDurationMs, 2 * 3_600_000);
  assert.equal(dry.report.census?.estimatedNewAudioBytes, 2 * bytes);
  assert.ok(h.lines.some((l) => /disk estimate for the rest: ~/.test(l)));
});

// --- private re-review of 26b65cb -------------------------------------------------------

test("[re-review F4] the disk estimate counts indexed recordings whose audio is still pending or failed", async () => {
  const recs = [1, 2, 3].map((n) => fakeRecording(n, `2026-11-0${n}T09:00:00`, { duration: 3_600_000, audioFailures: n === 1 ? 0 : 1 }));
  const h = harness({ recordings: recs });
  await h.pull({ since: "2026-11-01" }); // all 3 indexed; 2 downloads fail
  const bytes = h.row(recs[0]!.id).row!.audio_bytes!;
  const dry = await h.pull({ all: true, dryRun: true }, new Date(T.getTime() + 60_000));
  assert.equal(dry.report.newIds, 0, "nothing is new to the index");
  assert.equal(dry.report.census?.newDurationMs, 2 * 3_600_000, "but two hours of audio are still missing");
  assert.equal(dry.report.census?.estimatedNewAudioBytes, 2 * bytes);
});

test("[re-review F1] an ordinary pull never deletes or re-initializes an established recording whose manifest is missing", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00");
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  const { dir } = h.manifest(r.id);
  rmSync(join(dir, "manifest.json"));
  const before = readdirSync(dir).sort();
  const { report } = await h.pull({ since: "2026-11-01" }, new Date(T.getTime() + 3600_000));
  assert.equal(report.sweep.orphaned, 1);
  assert.deepEqual(readdirSync(dir).sort(), before, "folder untouched, audio kept");
  assert.equal(h.lines.some((l) => /no manifest\.json/.test(l)), true, "the owner is told");
});

test("[re-review F3] with a history of 1, a revision written after a fallback keeps the verified one, not the corrupt one", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] }, outline: { after: 2, items: [{ o: 1 }] } },
  });
  const h = harness({ recordings: [r] }, { revisionHistory: 1 });
  await h.pull({ since: "2026-11-01" }); // rev-0002: audio + details; rev-0003: transcript, polish, highlights-absent
  await h.pull({}, new Date(T.getTime() + 3600_000)); // rev-0004: + note
  const m = h.manifest(r.id);
  assert.equal(m.manifest.current.rev, "rev-0004");
  writeFile(join(m.dir, "rev-0004", "plaud", "note.json"), "tampered"); // newest is corrupt
  await h.pull({}, new Date(T.getTime() + 2 * 3600_000)); // falls back to rev-0003, writes rev-0005
  const after = h.manifest(r.id);
  assert.equal(after.fellBack, false);
  assert.deepEqual(after.manifest.history.map((e) => e.rev), ["rev-0003"], "history holds the VERIFIED predecessor");
  assert.ok(existsSync(join(after.dir, "rev-0003")), "and cleanup kept it on disk");
  // Prove the fallback still works: corrupt the new current; rev-0002 must verify.
  writeFile(join(after.dir, after.manifest.current.rev, "plaud", "transcript.json"), "tampered");
  const rr = readRecording(after.dir);
  assert.ok(rr.status === "ok" && rr.rev.rev === "rev-0003");
});

test("[re-review F6] recording details are saved with the audio and inherited by later text revisions", async () => {
  // NO text in the first run (every artifact appears only on the second check),
  // so nothing but the audio step can persist the details in run 1.
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: fullArtifacts(1) });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  const first = h.manifest(r.id);
  const metaAfterAudio = JSON.parse(readFileSync(join(first.dir, first.rev.rev, "meta.json"), "utf8"));
  assert.ok(metaAfterAudio.detail, "detail persisted when the audio was committed");
  assert.equal(metaAfterAudio.detail.presigned_url, undefined, "sanitized");
  await h.pull({}, new Date(T.getTime() + 3600_000)); // transcript arrives in a run with no audio fetch
  const later = h.manifest(r.id);
  const metaLater = JSON.parse(readFileSync(join(later.dir, later.rev.rev, "meta.json"), "utf8"));
  assert.ok(later.rev.artifacts["plaud/transcript.json"]);
  assert.deepEqual(metaLater.detail, metaAfterAudio.detail, "inherited, not null");
});

test("[re-review F2] a failing note does not keep the transcript out of the archive, and never ages out unasked", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { noteError: true });
  const h = harness({ recordings: [r] });
  const first = await h.pull({ since: "2026-11-01" });
  assert.equal(first.report.text.errors, 1, "the note failure is counted");
  assert.equal(h.row(r.id).arts.transcript, "present", "the transcript was saved anyway");
  assert.ok(h.manifest(r.id).rev.artifacts["plaud/transcript.json"]);
  assert.equal(h.row(r.id).arts.note, "pending");
  // Past the deadline the note has never been fetched successfully: it is retried, not declared absent.
  await h.pull({}, new Date(T.getTime() + 9 * DAY));
  assert.equal(h.row(r.id).arts.note, "pending");
  assert.equal(h.row(r.id).arts.highlights, "absent", "artifacts that WERE checked still age out");
  // When the note recovers, it is collected.
  h.fake.set({ recordings: [{ ...r, noteError: false }] });
  await h.pull({}, new Date(T.getTime() + 9 * DAY + 3600_000));
  assert.equal(h.row(r.id).arts.note, "present");
});

// --- Codex review of 3a7406e -------------------------------------------------------------

test("[codex 3a7406e #2] an unreadable artifact (EISDIR) falls back to the previous revision and the pull continues", async () => {
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } } });
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-11-01" });
  await h.pull({}, new Date(T.getTime() + 3600_000)); // note arrives in a new revision
  const m = h.manifest(r.id);
  const notePath = join(m.dir, m.manifest.current.rev, "plaud", "note.json");
  rmSync(notePath);
  mkdirSync(notePath); // a directory where the file should be: readFileSync throws EISDIR
  const res = await h.pull({}, new Date(T.getTime() + 2 * 3600_000));
  assert.equal(res.exitCode, EXIT.ok, "the pull did not crash");
  const after = h.manifest(r.id);
  assert.equal(after.fellBack, false, "a new verified revision replaced it");
  assert.ok(after.rev.artifacts["plaud/note.json"], "and the note was fetched again");
});

test("[codex 3a7406e #1] a note returned with data_content_error stays pending past the deadline and is archived once it loads", async () => {
  const broken = [{ data_type: "auto_sum_note", data_content: null, data_content_error: "Failed to fetch content from data_link" }];
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { items: broken } } });
  const h = harness({ recordings: [r] });
  const first = await h.pull({ since: "2026-11-01" });
  assert.equal(first.report.text.errors, 1, "counted as a failed fetch");
  assert.equal(h.row(r.id).arts.transcript, "present");
  assert.equal(h.row(r.id).arts.note, "pending");
  await h.pull({}, new Date(T.getTime() + 9 * DAY)); // well past the 7-day deadline
  assert.equal(h.row(r.id).arts.note, "pending", "never aged out: it was never successfully fetched");
  h.fake.set({ recordings: [{ ...r, artifacts: { ...fullArtifacts(), note: { items: [{ data_type: "auto_sum_note", data_content: "summary" }] } } }] });
  await h.pull({}, new Date(T.getTime() + 9 * DAY + 3600_000));
  assert.equal(h.row(r.id).arts.note, "present");
  const m = h.manifest(r.id);
  assert.match(readFileSync(join(m.dir, m.rev.rev, "plaud", "note.json"), "utf8"), /summary/);
});

test("[codex 3a7406e #3] --reconcile can never be bounded into a clean full-library result", async () => {
  assert.throws(() => parsePullArgs(["--reconcile", "--until", "2026-11-01"]), /whole library/);
  assert.throws(() => parsePullArgs(["--reconcile", "--since", "2026-11-01"]), /compare-only/);
  assert.throws(() => parsePullArgs(["--compare-only"]), /only works with --reconcile/);
  assert.deepEqual(parsePullArgs(["--reconcile", "--compare-only", "--since", "2026-11-15"]), { reconcile: true, compareOnly: true, since: "2026-11-15" });
  // Programmatic callers are held to the same rule…
  const old = fakeRecording(1, "2026-10-01T09:00:00");
  const h = harness({ recordings: [old, fakeRecording(2, "2026-11-04T09:00:00")] });
  const bounded = await h.pull({ reconcile: true, until: "2026-11-01" });
  assert.equal(bounded.exitCode, EXIT.error);
  assert.equal(bounded.report.defects, 0);
  // …and the window itself is always the whole library.
  assert.deepEqual(computeWindow({ reconcile: true, until: "2026-11-01", since: "2026-10-15" }, null, 14, T), { from: "1970-01-01", to: "2026-11-06" });
});

test("--reconcile --compare-only lists everything, writes nothing, and labels a scoped check as bounded", async () => {
  const older = [1, 2, 3].map((n) => fakeRecording(n, `2026-09-0${n}T09:00:00`));
  const recent = [4, 5].map((n) => fakeRecording(n, `2026-10-2${n}T09:00:00`));
  const h = harness({ recordings: [...older, ...recent] });
  await h.pull({ since: "2026-10-20" }); // the owner archives only recent recordings
  const archiveDirs = () => readdirSync(join(h.root, "2026")).sort().join(",");
  const before = { ledger: h.row(recent[0]!.id).row, dirs: archiveDirs() };

  const full = await h.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 3600_000));
  assert.equal(full.exitCode, EXIT.defects, "full-library: the 3 older ones are missing");
  assert.equal(full.report.comparison?.fullLibrary, true);
  assert.equal(full.report.comparison?.missing, 3);
  assert.deepEqual(full.report.comparison?.missingByMonth, { "2026-09": 3 });
  assert.ok(h.lines.some((l) => /FULL-LIBRARY reconciliation: 3/.test(l)));

  const scoped = await h.pull({ reconcile: true, compareOnly: true, since: "2026-10-20" }, new Date(T.getTime() + 7200_000));
  assert.equal(scoped.exitCode, EXIT.ok, "nothing missing in scope");
  assert.equal(scoped.report.comparison?.fullLibrary, false, "a scoped check never claims the whole library");
  assert.equal(scoped.report.comparison?.missingInScope, 0);
  assert.equal(scoped.report.comparison?.missing, 3);
  assert.ok(h.lines.some((l) => /BOUNDED comparison .* not a full-library reconciliation/.test(l)));

  // Nothing was written: no new recordings, no defect rows.
  assert.equal(archiveDirs(), before.dirs);
  const l = new Ledger(ledgerPath(h.root), { readonly: true });
  assert.equal(l.count(), 2);
  assert.equal((l.db.prepare("SELECT COUNT(*) n FROM defects").get() as { n: number }).n, 0);
  l.close();
});

// --- Codex review of a76bb6a ------------------------------------------------------------

test("[codex a76bb6a F1] a linked-content host refused by the allowlist is surfaced and the note retried, not dropped", async () => {
  const refused = [{ data_type: "auto_sum_note", data_content: null, data_content_error: "safe-fetch: host not in allowlist: notes.example.com" }];
  const r = fakeRecording(1, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { items: refused } } });
  const h = harness({ recordings: [r] });
  const res = await h.pull({ since: "2026-11-01" });
  assert.deepEqual(res.report.blockedHosts, ["notes.example.com"]);
  assert.equal(res.report.errors.link_host_not_allowed, 1);
  assert.equal(h.row(r.id).arts.note, "pending");
  assert.ok(h.lines.some((l) => /host notes\.example\.com .* not in PLAUD_ALLOWED_HOSTS/.test(l)));
});

test("[codex a76bb6a F2] a transcript whose later pages fail is never saved as complete; a later full fetch is archived", async () => {
  const long = Array.from({ length: 1200 }, (_, i) => ({ speaker: "S", content: `line ${i}` })); // 3 pages of 500
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    paginationBreaks: 1,
    artifacts: { ...fullArtifacts(), transcript: { items: long } },
  });
  const h = harness({ recordings: [r] });
  const first = await h.pull({ since: "2026-11-01" });
  assert.equal(first.report.errors.incomplete_pagination, 1);
  assert.equal(h.row(r.id).arts.transcript, "pending", "a partial transcript is never marked present");
  assert.equal(h.row(r.id).arts.note, "present", "the other artifacts were saved");
  assert.equal(h.manifest(r.id).rev.artifacts["plaud/transcript.json"], undefined);
  await h.pull({}, new Date(T.getTime() + 3600_000));
  const m = h.manifest(r.id);
  assert.equal(h.row(r.id).arts.transcript, "present");
  assert.equal(JSON.parse(readFileSync(join(m.dir, m.rev.rev, "plaud", "transcript.json"), "utf8")).length, 1200, "all pages");
});

test("[codex a76bb6a F4] an unreadable manifest isolates that recording; pull and index rebuild carry on with the rest", async () => {
  const bad = fakeRecording(1, "2026-11-03T09:00:00");
  const good = fakeRecording(2, "2026-11-04T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "late" }] } } });
  const h = harness({ recordings: [bad, good] });
  await h.pull({ since: "2026-11-01" });
  const { dir } = h.manifest(bad.id);
  rmSync(join(dir, "manifest.json"));
  mkdirSync(join(dir, "manifest.json")); // readFileSync → EISDIR
  const before = readdirSync(dir).sort();
  const res = await h.pull({}, new Date(T.getTime() + 3600_000));
  assert.equal(res.exitCode, EXIT.ok, "the pull did not stop");
  assert.equal(res.report.sweep.corrupt, 1);
  assert.equal(h.row(bad.id).row, undefined, "excluded from the derived index");
  assert.equal(h.row(good.id).arts.note, "present", "the healthy recording was still processed");
  assert.deepEqual(readdirSync(dir).sort(), before, "the damaged recording's files are preserved");
  const lock = ArchiveLock.tryAcquire(h.root)!;
  const l = new Ledger(ledgerPath(h.root));
  const rb = rebuildIndex(h.root, l, lock, new Date(T.getTime() + 7200_000));
  l.close();
  lock.release();
  assert.equal(rb.corrupt.length, 1);
  assert.equal(h.row(good.id).row?.audio_state, "audio_ok", "rebuild indexed the healthy one");
});

test("[codex a76bb6a F5] an orphan whose start_at moves to another month is never downloaded into a second folder", async () => {
  const r = fakeRecording(1, "2026-10-31T23:00:00");
  const h = harness({ recordings: [r] });
  await h.pull({ since: "2026-10-01" });
  const { dir } = h.manifest(r.id);
  assert.match(dir, /2026[/\\]10[/\\]/);
  const audioBefore = readFileSync(join(dir, "audio.mp3"));
  rmSync(join(dir, "manifest.json")); // e.g. a partial restore: now an orphan
  h.fake.set({ recordings: [{ ...r, start_at: "2026-11-01T01:00:00" }] }); // Plaud moves it into November
  const getFileBefore = h.fake.state().calls.get_file ?? 0;
  const res = await h.pull({ since: "2026-10-01" }, new Date(T.getTime() + 3600_000));
  assert.equal(res.report.sweep.orphaned, 1);
  assert.equal(res.report.newIds, 0, "not initialized again");
  assert.equal(existsSync(join(h.root, "2026", "11", r.id)), false, "no second folder");
  assert.equal(h.fake.state().calls.get_file ?? 0, getFileBefore, "no second download");
  assert.deepEqual(readFileSync(join(dir, "audio.mp3")), audioBefore, "the original audio is intact");
});

import { listPages } from "./pull.js";
import { readDiscoveryState } from "./discoveryState.js";

test("[codex a76bb6a F6] listPages: overlap that progresses completes; a repeated full page or the cap is an error", async () => {
  const mk = (n: number) => ({ id: `of_x${n}`, name: null, startAt: "2026-11-01T00:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z", durationMs: 1, serialNumber: null, raw: {} });
  const total = 250;
  // Each page re-sends the last 10 of the previous one (legitimate overlap).
  const overlapping = { list: async (_w: unknown, p: { page: number }) => Array.from({ length: 100 }, (_, i) => (p.page - 1) * 90 + i).filter((n) => n < total).map(mk) };
  const ids = new Set<string>();
  for await (const page of listPages(overlapping, { from: "a", to: "b" })) for (const it of page) ids.add(it.id);
  assert.equal(ids.size, total);
  const repeating = { list: async () => Array.from({ length: 100 }, (_, i) => mk(i)) };
  await assert.rejects(async () => { for await (const _ of listPages(repeating, { from: "a", to: "b" })) void _; }, /listing stalled/);
  const endless = { list: async (_w: unknown, p: { page: number }) => Array.from({ length: 100 }, (_, i) => mk(p.page * 1000 + i)) };
  await assert.rejects(async () => { for await (const _ of listPages(endless, { from: "a", to: "b" }, 3)) void _; }, /did not end within 3 pages/);
});

test("[codex a76bb6a F6] a stalled source stops promptly, gives no clean comparison, and leaves discovery pending", async () => {
  const recs = Array.from({ length: 150 }, (_, i) => fakeRecording(i + 1, new Date(Date.UTC(2026, 9, 1) + i * 3600_000).toISOString().replace(".000Z", "")));
  const h = harness({ recordings: recs, repeatFirstPage: true });
  const cmp = await h.pull({ reconcile: true, compareOnly: true });
  assert.equal(cmp.exitCode, EXIT.error, "no clean (or any) comparison from a stalled listing");
  assert.equal(cmp.report.comparison, undefined);
  assert.ok(cmp.report.pages <= 2, "stopped promptly");
  const dry = await h.pull({ all: true, dryRun: true });
  assert.equal(dry.exitCode, EXIT.error);
  const pull = await h.pull({ all: true });
  assert.equal(pull.exitCode, EXIT.error);
  assert.deepEqual(readDiscoveryState(h.root)?.pending, { from: "1970-01-01", to: "2026-11-06" }, "the range stays pending");
  h.fake.set({ recordings: recs }); // the source recovers
  const next = await h.pull({}, new Date(T.getTime() + 3600_000)); // an ORDINARY pull resumes it
  assert.equal(next.report.run.window?.from, "1970-01-01");
  assert.equal(next.report.newIds, 150 - pull.report.newIds);
  assert.equal(readDiscoveryState(h.root)?.pending, null);
});

test("[codex a76bb6a F3] compare-only uses the manifests, not a stale index, and changes nothing", async () => {
  const a = fakeRecording(1, "2026-11-03T09:00:00");
  const b = fakeRecording(2, "2026-11-04T09:00:00");
  const h = harness({ recordings: [a, b] });
  await h.pull({ since: "2026-11-01" });
  const snapshot = () => {
    const l = new Ledger(ledgerPath(h.root), { readonly: true });
    try {
      return { rows: [...l.allIds()].sort(), dirs: readdirSync(join(h.root, "2026", "11")).sort() };
    } finally {
      l.close();
    }
  };
  // Stale row: a's folder is gone but its index row remains.
  rmSync(h.manifest(a.id).dir, { recursive: true });
  const stale = snapshot();
  const r1 = await h.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 3600_000));
  assert.equal(r1.exitCode, EXIT.defects, "a missing recording is never masked by its stale row");
  assert.equal(r1.report.comparison?.missing, 1);
  assert.equal(r1.report.comparison?.indexDisagreements, 1);
  assert.deepEqual(snapshot(), stale, "archive and index untouched");
  // Inverse: b's manifest is valid but its index row is gone.
  const l = new Ledger(ledgerPath(h.root));
  l.remove(b.id);
  l.close();
  await h.pull({ since: "2026-11-01" }, new Date(T.getTime() + 7200_000)); // restores a; the sweep re-derives b's row…
  const l2 = new Ledger(ledgerPath(h.root));
  l2.remove(b.id); // …so remove it again, without a pull afterwards
  l2.close();
  const inverse = snapshot();
  const r2 = await h.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 9000_000));
  assert.equal(r2.exitCode, EXIT.ok, "a valid manifest counts as archived even without its index row");
  assert.equal(r2.report.comparison?.missing, 0);
  assert.equal(r2.report.comparison?.indexDisagreements, 1);
  assert.deepEqual(snapshot(), inverse, "archive and index untouched");
});

test("[codex a76bb6a F7] compare-only --since uses the local day boundary (TZ=Asia/Tokyo)", async () => {
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  try {
    // 2026-11-14T15:30Z is 00:30 on 2026-11-15 in Tokyo; never archived.
    const edge = fakeRecording(1, "2026-11-14T15:30:00");
    const archivedOne = fakeRecording(2, "2026-11-20T09:00:00");
    const h = harness({ recordings: [archivedOne] });
    await h.pull({ since: "2026-11-15" }, new Date("2026-11-21T00:00:00Z"));
    h.fake.set({ recordings: [edge, archivedOne] });
    const res = await h.pull({ reconcile: true, compareOnly: true, since: "2026-11-15" }, new Date("2026-11-21T01:00:00Z"));
    assert.equal(res.report.comparison?.missingInScope, 1, "in scope by its local (MCP) day");
    assert.equal(res.exitCode, EXIT.defects);
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

// --- Codex review of 7c26e4b -------------------------------------------------------------

test("[codex 7c26e4b F1] compare-only counts a recording only if a retained revision verifies; it changes nothing", async () => {
  const a = fakeRecording(1, "2026-11-03T09:00:00", { artifacts: { ...fullArtifacts(), note: { after: 1, items: [{ data_content: "n" }] } } });
  const b = fakeRecording(2, "2026-11-04T09:00:00");
  const h = harness({ recordings: [a, b] });
  await h.pull({ since: "2026-11-01" });
  await h.pull({}, new Date(T.getTime() + 3600_000)); // a gets a newer revision; its older ones are retained
  const snap = () => {
    const l = new Ledger(ledgerPath(h.root), { readonly: true });
    try {
      const files = (d: string): string[] =>
        readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)).map((f) => `${e.name}/${f}`) : [`${e.name}:${readFileSync(join(d, e.name)).length}`]));
      return { rows: l.dumpDerived(), tree: files(join(h.root, "2026")).sort().join("\n") };
    } finally {
      l.close();
    }
  };
  // Fallback case: only a's CURRENT revision is corrupt — an older one still verifies.
  const ma = h.manifest(a.id);
  writeFile(join(ma.dir, ma.manifest.current.rev, "plaud", "note.json"), "tampered");
  let before = snap();
  const r1 = await h.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 7200_000));
  assert.equal(r1.exitCode, EXIT.ok, "a verified fallback still counts as archived");
  assert.equal(r1.report.comparison?.missing, 0);
  assert.deepEqual(snap(), before, "archive and index untouched");
  // No revision verifies: b is reported and counted as missing.
  const mb = h.manifest(b.id);
  for (const e of [mb.manifest.current, ...mb.manifest.history]) writeFile(join(mb.dir, e.rev, "meta.json"), "tampered");
  before = snap();
  const r2 = await h.pull({ reconcile: true, compareOnly: true }, new Date(T.getTime() + 9000_000));
  assert.equal(r2.exitCode, EXIT.defects, "an unverifiable recording is never counted as archived");
  assert.equal(r2.report.comparison?.missing, 1);
  assert.equal(r2.report.comparison?.unverifiable, 1);
  assert.ok(h.lines.some((l) => /1 with no revision that verifies/.test(l)));
  assert.deepEqual(snap(), before, "archive and index untouched");
});

test("[codex 7c26e4b F2] a transcript cut short by an empty terminal page with a changed total is not saved; a full fetch is", async () => {
  const long = Array.from({ length: 1200 }, (_, i) => ({ speaker: "S", content: `line ${i}` })); // pages of 500
  const r = fakeRecording(1, "2026-11-04T09:00:00", {
    truncatedContinuations: 1, // page 1 advertises total 1200; page 2 is empty, says total 500, no next_cursor
    artifacts: { ...fullArtifacts(), transcript: { items: long } },
  });
  const h = harness({ recordings: [r] });
  const first = await h.pull({ since: "2026-11-01" });
  assert.equal(first.report.errors.incomplete_pagination, 1);
  assert.equal(h.row(r.id).arts.transcript, "pending", "the truncated 500-line transcript was not saved as complete");
  assert.equal(h.manifest(r.id).rev.artifacts["plaud/transcript.json"], undefined);
  assert.equal(h.row(r.id).arts.note, "present", "other artifacts were still saved");
  await h.pull({}, new Date(T.getTime() + 3600_000));
  const m = h.manifest(r.id);
  assert.equal(h.row(r.id).arts.transcript, "present");
  assert.equal(JSON.parse(readFileSync(join(m.dir, m.rev.rev, "plaud", "transcript.json"), "utf8")).length, 1200);
});

// --- Codex review of 6416ec7 -------------------------------------------------------------

for (const [label, knob, size] of [
  ["a first page whose offset is the string \"0\" is a failed fetch, not a one-item block", { malformedFirstPages: 1 }, 600],
  ["a continuation that repeats segment 1 and omits offset/returned/total is a failed fetch", { bareContinuations: 1 }, 501],
] as const) {
  test(`[codex 6416ec7] ${label}; a later valid fetch is archived`, async () => {
    const lines = Array.from({ length: size }, (_, i) => ({ speaker: "S", content: `line ${i}` }));
    const r = fakeRecording(1, "2026-11-04T09:00:00", { ...knob, artifacts: { ...fullArtifacts(), transcript: { items: lines } } });
    const h = harness({ recordings: [r] });
    const first = await h.pull({ since: "2026-11-01" });
    assert.equal(first.report.errors.incomplete_pagination, 1);
    assert.equal(h.row(r.id).arts.transcript, "pending", "no transcript archived from an invalid page");
    assert.equal(h.manifest(r.id).rev.artifacts["plaud/transcript.json"], undefined);
    assert.equal(h.row(r.id).arts.note, "present", "other successful artifacts are still saved");
    await h.pull({}, new Date(T.getTime() + 3600_000));
    const m = h.manifest(r.id);
    assert.equal(h.row(r.id).arts.transcript, "present");
    assert.equal(JSON.parse(readFileSync(join(m.dir, m.rev.rev, "plaud", "transcript.json"), "utf8")).length, size);
  });
}

// --- P0 gap assessment: one bad entry, or a dead source, must not mislead a run ---

/** An archive with one healthy recording plus a folder holding only a rev-0001 with this meta.json. */
async function withDamagedInit(meta: (healthyDir: string) => string) {
  const [a, b] = [fakeRecording(1, "2026-11-03T09:00:00"), fakeRecording(2, "2026-11-04T09:00:00")];
  const h = harness({ recordings: [a] });
  await h.pull({ since: "2026-11-01" });
  const dir = absDir(h.root, "2026/11/of_fake000099");
  mkdirSync(join(dir, "rev-0001"), { recursive: true });
  const metaPath = join(dir, "rev-0001", "meta.json");
  const text = meta(h.manifest(a.id).dir);
  writeFileSync(metaPath, text);
  h.fake.set({ recordings: [a, b, fakeRecording(99, "2026-11-04T10:00:00")] });
  return { h, b, dir, metaPath, text };
}

for (const [label, meta] of [
  ["truncated JSON", () => '{"schema":2,'],
  ["valid JSON of the wrong shape", () => '{"schema":2,"id":"of_fake000099","observed":{}}'],
] as const) {
  test(`FR14b/R3-2: an interrupted init whose meta.json is damaged (${label}) is set aside untouched; pull and rebuild carry on`, async () => {
    const { h, b, dir, metaPath, text } = await withDamagedInit(meta);
    const res = await h.pull({}, new Date(T.getTime() + 3600_000));
    assert.equal(res.exitCode, EXIT.ok);
    assert.equal(res.report.sweep.orphaned, 1);
    assert.equal(h.row(b.id).row?.audio_state, "audio_ok", "the other new recording was archived");
    assert.equal(h.row("of_fake000099").row, undefined, "not indexed, although Plaud lists it");
    assert.deepEqual(readdirSync(dir), ["rev-0001"], "no manifest invented, no audio added");
    assert.equal(readFileSync(metaPath, "utf8"), text);
    const lock = ArchiveLock.tryAcquire(h.root)!;
    const l = new Ledger(ledgerPath(h.root));
    const rb = rebuildIndex(h.root, l, lock, new Date(T.getTime() + 7200_000));
    l.close();
    lock.release();
    assert.equal(rb.orphaned.length, 1);
  });
}

test("a dangling symlink among the archive's folders does not stop a pull", async () => {
  const h = harness({ recordings: [fakeRecording(1, "2026-11-03T09:00:00")] });
  await h.pull({ since: "2026-11-01" });
  for (const p of ["2025", "2026/10", "2026/11/of_gone"]) symlinkSync(join(h.root, "no-such-target"), join(h.root, p));
  const res = await h.pull({}, new Date(T.getTime() + 3600_000));
  assert.equal(res.exitCode, EXIT.ok);
  assert.equal(res.report.sweep.scanned, 1);
});

test("FR14b: a symlinked .part fails that recording alone; its target and the other recordings are unaffected", async () => {
  const [a, b] = [fakeRecording(1, "2026-11-03T09:00:00", { audioFailures: 1 }), fakeRecording(2, "2026-11-04T09:00:00")];
  const h = harness({ recordings: [a] });
  await h.pull({ since: "2026-11-01" });
  assert.equal(h.row(a.id).row?.audio_state, "audio_failed");
  const victim = join(tempRoot("outside"), "victim");
  writeFileSync(victim, "KEEP");
  const part = join(h.manifest(a.id).dir, "audio.mp3.part");
  rmSync(part, { force: true });
  symlinkSync(victim, part);
  h.fake.set({ recordings: [{ ...a, audioFailures: 0 }, b] });
  const res = await h.pull({}, new Date(T.getTime() + DAY));
  assert.equal(res.exitCode, EXIT.ok);
  assert.deepEqual(res.report.errors, { part_symlink: 1 });
  assert.equal(readFileSync(victim, "utf8"), "KEEP");
  assert.equal(h.row(b.id).row?.audio_state, "audio_ok");
});

test("FR1c: when Plaud's MCP process dies, the run stops with an error and charges no recording; the next pull finishes", async () => {
  for (const phase of ["detail", "text"] as const) {
    const recs = [1, 2, 3, 4].map((n) => fakeRecording(n, `2026-11-0${n}T09:00:00`));
    const h = harness({ recordings: recs });
    let calls = 0;
    const res = await runPull(
      { since: "2026-10-30" },
      {
        cfg: h.cfg,
        openSource: async () => {
          const s = await h.fake.open();
          // The real child exits just before the 2nd call of this phase.
          const dieAtSecond = async () => {
            if (++calls === 2) await s.close();
          };
          return {
            ...s,
            detail: async (id: string) => {
              if (phase === "detail") await dieAtSecond();
              return s.detail(id);
            },
            text: async (id: string, want?: Parameters<typeof s.text>[1]) => {
              if (phase === "text") await dieAtSecond();
              return s.text(id, want);
            },
          };
        },
        isAllowedHost: (x) => x.startsWith("127.0.0.1"),
        now: () => T,
        rand: () => 0.5,
        log: (l) => h.lines.push(l),
      },
    );
    assert.equal(res.exitCode, EXIT.error, phase);
    assert.equal(calls, 2, `${phase}: stopped at once`);
    assert.deepEqual(res.report.errors, { mcp_closed: 1 });
    assert.equal(res.report.audio.failed, 0);
    assert.equal(res.report.text.errors, 0);
    assert.match(res.report.note ?? "", /run pull again/);
    for (const r of recs) assert.equal(h.row(r.id).row?.audio_attempts, 0, `${phase}: no attempt charged`);
    const next = await h.pull({}, new Date(T.getTime() + 60_000));
    assert.equal(next.exitCode, EXIT.ok);
    for (const r of recs) {
      assert.equal(h.row(r.id).row?.audio_state, "audio_ok");
      assert.equal(h.row(r.id).row?.text_bundle_state, "plaud_text_ok");
    }
  }
});
