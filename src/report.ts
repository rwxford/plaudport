import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { absDir, AUDIO, defaultStateDir, ledgerPath } from "./archive/layout.js";
import { Ledger } from "./ledger/db.js";
import { assertStateFor } from "./archive/statePaths.js";

/**
 * `plaudport report` (PRD FR22, partial; P0-PLAN T9 and §7 "§13 defaults P0
 * installs"). Read-only over the ledger: state totals, retry escalation, error
 * classes, the last run, and — with `--lag` — the sync-lag readout that will
 * replace the 14-day overlap default with evidence. Redacted by default: counts,
 * states and error classes only; ids appear only when redaction is off.
 */

export interface Percentiles {
  n: number;
  max: number | null;
  p95: number | null;
  median: number | null;
}

/**
 * Eligible (ordinary-pull) samples needed before `report --lag` prints a
 * recommended window. With n samples the largest one covers, on average, the
 * n/(n+1) quantile of sync lag, so 20 puts the recommendation near the p95 the
 * report already prints; fewer would let one or two pulls decide it. This only
 * gates printing a number: the decision schedule (30 days of samples or P6) is
 * unchanged.
 */
export const LAG_MIN_ELIGIBLE_SAMPLES = 20;

export function percentiles(values: number[]): Percentiles {
  if (!values.length) return { n: 0, max: null, p95: null, median: null };
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
  return { n: s.length, max: s[s.length - 1]!, p95: at(0.95), median: at(0.5) };
}

export interface Report {
  recordings: number;
  audio: Record<string, number>;
  textBundle: Record<string, number>;
  artifacts: Record<string, Record<string, number>>;
  attemptsHistogram: Record<string, number>;
  errorClasses: Record<string, number>;
  escalated: { threshold: number; count: number; ids?: string[] };
  lastRun: null | {
    kind: string;
    startedAt: string;
    finishedAt: string | null;
    listed: number | null;
    newIds: number | null;
    defects: number | null;
    requests: number | null;
    rateLimited: number | null;
  };
  lag?: {
    /**
     * The §13 recommendation: 2 × the longest first-seen lag among recordings
     * first discovered by an ORDINARY pull, in whole days, rounded up. `null`
     * when there are fewer than `minEligibleSamples` such recordings — never a
     * number then. Informs calibration only; it never changes configuration.
     */
    impliedOverlapDays: number | null;
    evidence: "sufficient" | "insufficient";
    eligibleSamples: number;
    minEligibleSamples: number;
    /** first_seen_at − start_at, ordinary-pull discoveries only (an upper bound on sync lag). */
    ordinaryFirstSeenHours: Percentiles;
    /** Samples left out of the recommendation, by the kind of run that found them. */
    excluded: Record<string, number>;
    /** Diagnostic only: Plaud 4.0 can set created_at = start_at for a late sync. */
    createdMinusStartHours: Percentiles;
    configuredOverlapDays: number;
    textResolutionHours: Percentiles;
    configuredTextTimeoutDays: number;
    note: string;
  };
  audioVerify?: { sampled: number; ok: number; mismatched: number; missing: number };
}

const countBy = (rows: { k: string | number | null; n: number }[]) =>
  Object.fromEntries(rows.map((r) => [String(r.k), r.n])) as Record<string, number>;

export async function buildReport(
  root: string,
  opts: {
    lag?: boolean;
    verifyAudio?: number;
    revealIds?: boolean;
    retryReportAfter: number;
    overlapDays: number;
    textTimeoutDays: number;
    /** Local state dir holding the ledger (default: inside the archive). */
    stateDir?: string;
    /** Eligible samples needed before a window is recommended (default LAG_MIN_ELIGIBLE_SAMPLES). */
    minLagSamples?: number;
    rand?: () => number;
  },
): Promise<Report | null> {
  // Before the ledger is opened, in either layout (Codex review of dbf528c, F4).
  assertStateFor(root, opts.stateDir ?? defaultStateDir(root));
  if (!existsSync(ledgerPath(root, opts.stateDir))) return null;
  const l = new Ledger(ledgerPath(root, opts.stateDir), { readonly: true });
  try {
    const q = <T>(sql: string, ...a: unknown[]) => l.db.prepare(sql).all(...a) as T[];
    const artRows = q<{ artifact: string; state: string; n: number }>(
      "SELECT artifact, state, COUNT(*) n FROM recording_artifacts GROUP BY artifact, state",
    );
    const artifacts: Report["artifacts"] = {};
    for (const r of artRows) (artifacts[r.artifact] ??= {})[r.state] = r.n;

    const esc = q<{ id: string }>("SELECT id FROM recordings WHERE audio_attempts >= ? AND audio_state != 'audio_ok' ORDER BY id", opts.retryReportAfter);

    const run = q<Record<string, string | number | null>>("SELECT * FROM runs ORDER BY started_at DESC LIMIT 1")[0];
    let lastRun: Report["lastRun"] = null;
    if (run) {
      let requests: number | null = null;
      let rateLimited: number | null = null;
      if (typeof run.report_path === "string" && existsSync(run.report_path)) {
        try {
          const j = JSON.parse(readFileSync(run.report_path, "utf8")) as { source?: { requests: number; rateLimited: number } };
          requests = j.source?.requests ?? null;
          rateLimited = j.source?.rateLimited ?? null;
        } catch {
          /* report file unreadable: counts unknown */
        }
      }
      lastRun = {
        kind: String(run.kind),
        startedAt: String(run.started_at),
        finishedAt: (run.finished_at as string | null) ?? null,
        listed: run.listed as number | null,
        newIds: run.new_ids as number | null,
        defects: run.defects as number | null,
        requests,
        rateLimited,
      };
    }

    const rep: Report = {
      recordings: l.count(),
      audio: countBy(q("SELECT audio_state k, COUNT(*) n FROM recordings GROUP BY audio_state")),
      textBundle: countBy(q("SELECT text_bundle_state k, COUNT(*) n FROM recordings GROUP BY text_bundle_state")),
      artifacts,
      attemptsHistogram: countBy(q("SELECT audio_attempts k, COUNT(*) n FROM recordings GROUP BY audio_attempts ORDER BY audio_attempts")),
      errorClasses: countBy(q("SELECT audio_last_error k, COUNT(*) n FROM recordings WHERE audio_last_error IS NOT NULL GROUP BY audio_last_error")),
      escalated: { threshold: opts.retryReportAfter, count: esc.length, ...(opts.revealIds ? { ids: esc.map((e) => e.id) } : {}) },
      lastRun,
    };

    if (opts.lag) {
      // Ledgers from before discovery provenance lack the column until the next
      // pull migrates them; every sample is then unknown (report never writes).
      const hasBy = (q<{ name: string }>("PRAGMA table_info(sync_lag_samples)")).some((c) => c.name === "first_seen_by");
      const lags = q<{ start_at: string; created_at: string; lag_hours: number; first_seen_by: string | null }>(
        `SELECT start_at, created_at, lag_hours, ${hasBy ? "first_seen_by" : "NULL AS first_seen_by"} FROM sync_lag_samples`,
      );
      const eligible = lags.filter((r) => r.first_seen_by === "ordinary");
      const excluded: Record<string, number> = {};
      for (const r of lags) if (r.first_seen_by !== "ordinary") excluded[r.first_seen_by ?? "unknown"] = (excluded[r.first_seen_by ?? "unknown"] ?? 0) + 1;
      const ordinary = percentiles(eligible.map((r) => r.lag_hours));
      const created = percentiles(lags.map((r) => (Date.parse(r.created_at) - Date.parse(r.start_at)) / 3_600_000));
      // Time from pending to the last artifact that arrived, for resolved bundles.
      const res = q<{ since: string; last: string | null }>(
        `SELECT r.text_pending_since since, MAX(a.last_checked_at) last FROM recordings r
         JOIN recording_artifacts a ON a.recording_id = r.id AND a.state = 'present'
         WHERE r.text_bundle_state = 'plaud_text_ok' AND r.text_pending_since IS NOT NULL GROUP BY r.id`,
      );
      const resolution = percentiles(res.filter((r) => r.last).map((r) => (Date.parse(r.last!) - Date.parse(r.since)) / 3_600_000));
      // The §13 rule: overlap = 2 × the longest observed gap between recording
      // and first appearing in the listing. Only ordinary-pull discoveries
      // measure that gap (a backfill "first sees" old recordings whenever it
      // runs), and even they include the time since the previous pull, so the
      // figure is an upper bound. Plaud's created_at is NOT used: Plaud 4.0 can
      // set it equal to start_at for a late sync (issue #13).
      const min = opts.minLagSamples ?? LAG_MIN_ELIGIBLE_SAMPLES;
      const sufficient = eligible.length >= min && ordinary.max !== null;
      rep.lag = {
        impliedOverlapDays: sufficient ? Math.max(1, Math.ceil((2 * Math.max(0, ordinary.max!)) / 24)) : null,
        evidence: sufficient ? "sufficient" : "insufficient",
        eligibleSamples: eligible.length,
        minEligibleSamples: min,
        ordinaryFirstSeenHours: ordinary,
        excluded,
        createdMinusStartHours: created,
        configuredOverlapDays: opts.overlapDays,
        textResolutionHours: resolution,
        configuredTextTimeoutDays: opts.textTimeoutDays,
        note:
          "Calibration (class c): informs the overlap default, never changes it; the default stays pending until 30 days of samples or P6, whichever is first (P0-PLAN §7).",
      };
    }

    if (opts.verifyAudio && opts.verifyAudio > 0) {
      const ok = q<{ dir: string; audio_sha256: string }>("SELECT dir, audio_sha256 FROM recordings WHERE audio_state='audio_ok'");
      const rand = opts.rand ?? Math.random;
      const sample = [...ok].sort(() => rand() - 0.5).slice(0, opts.verifyAudio);
      const v = { sampled: sample.length, ok: 0, mismatched: 0, missing: 0 };
      for (const r of sample) {
        const p = join(absDir(root, r.dir), AUDIO);
        if (!existsSync(p)) {
          v.missing++;
          continue;
        }
        (await sha256File(p)) === r.audio_sha256 ? v.ok++ : v.mismatched++;
      }
      rep.audioVerify = v;
    }
    return rep;
  } finally {
    l.close();
  }
}

function sha256File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(p)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

const fmt = (p: Percentiles, unit = "h") =>
  p.n ? `n=${p.n}, median ${p.median!.toFixed(1)}${unit}, p95 ${p.p95!.toFixed(1)}${unit}, max ${p.max!.toFixed(1)}${unit}` : "no samples yet";

export function renderReport(r: Report): string {
  const kv = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ") || "—";
  const lines = [
    `Recordings in the archive: ${r.recordings}`,
    `  audio: ${kv(r.audio)}`,
    `  Plaud text bundles: ${kv(r.textBundle)}`,
    ...Object.entries(r.artifacts).map(([a, s]) => `    ${a}: ${kv(s)}`),
    `  download attempts: ${Object.entries(r.attemptsHistogram).map(([k, v]) => `${k}× ${v}`).join(", ") || "—"}`,
    `  last error classes: ${kv(r.errorClasses)}`,
    `  failing ≥ ${r.escalated.threshold} times: ${r.escalated.count}${r.escalated.ids ? ` (${r.escalated.ids.join(", ")})` : ""}`,
  ];
  if (r.lastRun) {
    const lr = r.lastRun;
    lines.push(
      `Last run: ${lr.kind} at ${lr.startedAt} — listed ${lr.listed ?? "?"}, new ${lr.newIds ?? "?"}, defects ${lr.defects ?? "?"}, ` +
        `${lr.requests ?? "?"} request(s), ${lr.rateLimited ?? "?"} rate-limited`,
    );
  }
  if (r.lag) {
    lines.push(
      "Sync lag (§13 overlap window calibration):",
      `  first seen − start_at, ordinary pulls (upper bound on sync lag; includes time between pulls): ${fmt(r.lag.ordinaryFirstSeenHours)}`,
      r.lag.impliedOverlapDays === null
        ? `  recommended overlap: insufficient evidence — ${r.lag.eligibleSamples} eligible sample(s), ${r.lag.minEligibleSamples} needed; configured ${r.lag.configuredOverlapDays} day(s)`
        : `  recommended overlap (2 × max, rounded up): ${r.lag.impliedOverlapDays} day(s); configured ${r.lag.configuredOverlapDays} day(s)`,
      `  excluded from the recommendation: ${Object.entries(r.lag.excluded).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
      `  diagnostic, not a sync-lag measure — Plaud created_at − start_at: ${fmt(r.lag.createdMinusStartHours)}`,
      `  Plaud text, pending → last artifact: ${fmt(r.lag.textResolutionHours)}; timeout ${r.lag.configuredTextTimeoutDays} day(s)`,
      `  ${r.lag.note}`,
    );
  }
  if (r.audioVerify) {
    const v = r.audioVerify;
    lines.push(`Audio re-verification: ${v.ok}/${v.sampled} match${v.mismatched ? `, ${v.mismatched} MISMATCHED` : ""}${v.missing ? `, ${v.missing} MISSING` : ""}`);
  }
  return lines.join("\n");
}
