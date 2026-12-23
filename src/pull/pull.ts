import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PipelineConfig } from "../config.js";
import { AUDIO, absDir, ledgerPath, META, recordingRelDir, reportsDir } from "../archive/layout.js";
import { ensureDirDurable, writeExclusive } from "../archive/fsx.js";
import { ArchiveClaimedError, ArchiveLock } from "../archive/lock.js";
import { assertStateFor, isSplit, isWithin, maybeSynced, StateDirError, TEST_HOOKS } from "../archive/statePaths.js";
import { ARTIFACT_FILE, ARTIFACTS, parseManifest, type Artifact, type FirstSeenBy, type Manifest } from "../archive/manifest.js";
import {
  allocateRev,
  buildMeta,
  cleanupRecording,
  commitAudio,
  commitManifest,
  completeInterruptedInit,
  initializeRecording,
  listRecordingDirs,
  readRecording,
  readRevisionFile,
  readRevisionFiles,
  sha256,
  withRevision,
  writeRevision,
  type MetaDoc,
  type ReadResult,
  type RevisionFiles,
} from "../archive/revision.js";
import { Ledger } from "../ledger/db.js";
import { sweepArchive, type SweepResult } from "../ledger/sweep.js";
import { stripSecrets } from "../sources/plaudMcp.js";
import { AuthError, SourceClosedError, SourceError, type PlaudText, type RecordingDetail, type RecordingSource, type RecordingSummary } from "../sources/types.js";
import { afterComplete, readDiscoveryState, withPending, writeDiscoveryState, type DiscoveryState } from "./discoveryState.js";
import { DownloadError, downloadToPart } from "./download.js";
import {
  applyTextCheck,
  DAY_MS,
  deriveBundle,
  initialArtifacts,
  initialAudio,
  nextAudio,
  allPendingChecked,
  pastTextDeadline,
  reconcileManifestWithRevision,
  reopenAbsent,
  urlNeedsRefresh,
} from "./states.js";

/**
 * `plaudport pull` (PRD FR1, FR1a–d, FR3; P0-PLAN §7).
 *
 *   0  take the OS archive lock (exit 3 if busy)
 *   0b startup reconcile of EVERY recording dir (manifest is authority)
 *   1  window: overlap from the newest known recording, or --since/--until/--all
 *   2  list every page; manifest-first discovery write for each id BEFORE any download
 *   3  audio for audio_pending ∪ due audio_failed, oldest first
 *   4  text for every pending bundle regardless of age, capped, oldest first
 *   5  run row + redacted JSON report
 */

export const EXIT = { ok: 0, defects: 2, busy: 3, auth: 4, error: 1 } as const;
const PAGE_SIZE = 100;
const EPOCH = "1970-01-01";
const LAST_SEEN_REFRESH_MS = 3_600_000;
const CONFIG_ERRORS = new Set(["host_not_allowed", "insecure_url"]);

export interface PullOptions {
  since?: string;
  until?: string;
  all?: boolean;
  reconcile?: boolean;
  /**
   * With `reconcile`: list the whole library and compare it with the archive,
   * writing nothing (no archiving, no defect rows). `since` then only SCOPES
   * which missing recordings count; the run is reported as bounded.
   */
  compareOnly?: boolean;
  dryRun?: boolean;
  /** Reopen absent artifacts for these ids, or for every recording. */
  recheckText?: string[] | "all";
}

export interface PullDeps {
  cfg: PipelineConfig;
  openSource: () => Promise<RecordingSource>;
  isAllowedHost: (host: string) => boolean;
  now?: () => Date;
  rand?: () => number;
  log?: (line: string) => void;
  /** Show ids in the report/log (only when PLAUD_REDACT_SAMPLES=false). */
  revealIds?: boolean;
  downloadIdleTimeoutMs?: number;
}

export interface DryRunCensus {
  distinct: number;
  duplicates: number;
  byYear: Record<string, number>;
  byMonth: Record<string, number>;
  /** Listing field name → how many distinct items carry it. */
  fields: Record<string, number>;
  /** Boolean listing fields → how many items are true / false. */
  flags: Record<string, { true: number; false: number }>;
  /** Sum of listed recordings' duration, and of those whose audio is not yet archived. */
  durationMs: number;
  newDurationMs: number;
  /** newDurationMs × the archive's measured bytes per ms; null with no audio yet. */
  estimatedNewAudioBytes: number | null;
}

export interface PullReport {
  run: { id: string; kind: "pull" | "reconcile"; startedAt: string; finishedAt: string; window: { from: string; to: string } | null; dryRun: boolean };
  listed: number;
  pages: number;
  newIds: number;
  adopted: number;
  corrupt: number;
  audio: { attempted: number; ok: number; failed: number; urlRefreshed: number };
  text: { checked: number; newlyPresent: number; agedOut: number; resolved: number; errors: number };
  defects: number;
  errors: Record<string, number>;
  source: { requests: number; rateLimited: number; retries: number };
  sweep: Omit<SweepResult, "corrupt" | "fellBack" | "orphaned"> & { corrupt: number; fellBack: number; orphaned: number };
  /** --reconcile --compare-only: the comparison (counts only). */
  comparison?: ReconcileComparison;
  /** --dry-run only: counts and field names, never ids or values. */
  census?: DryRunCensus;
  /** Hosts refused by PLAUD_ALLOWED_HOSTS for audio or linked content (hostnames only). */
  blockedHosts: string[];
  /** Ids only when redaction is off. */
  samples?: { defects: string[]; newIds: string[] };
  outcome: "ok" | "busy" | "auth" | "error";
  note?: string;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => day(new Date(Date.parse(ymd + "T00:00:00Z") + n * DAY_MS));

export function computeWindow(
  opts: Pick<PullOptions, "since" | "until" | "all" | "reconcile">,
  maxStartAt: string | null,
  overlapDays: number,
  now: Date,
): { from: string; to: string } {
  // An explicit --until is an exact inclusive bound (G2 compares one day with
  // the web UI); otherwise one day of slack past today (F6).
  // A reconciliation is always the whole library, whatever else was passed
  // (Codex review of 3a7406e, finding 3).
  const to = opts.reconcile ? addDays(day(now), 1) : opts.until ?? addDays(day(now), 1);
  let from: string;
  if (opts.all || opts.reconcile) from = EPOCH; // --since never narrows a reconcile listing
  else if (opts.since) from = opts.since;
  else if (maxStartAt) from = addDays(day(new Date(maxStartAt)), -overlapDays - 1);
  else from = addDays(day(now), -overlapDays);
  return { from, to };
}

/**
 * The window a pull lists: from what a completed listing covered (or, with no
 * discovery state yet, the ledger's newest recording), widened to include any
 * unfinished earlier listing unless the owner gave an explicit range.
 */
export function plannedWindow(
  opts: Pick<PullOptions, "since" | "until" | "all" | "reconcile">,
  prior: DiscoveryState | null,
  ledgerMax: string | null,
  overlapDays: number,
  now: Date,
): { from: string; to: string } {
  const base = prior ? prior.coveredMaxStartAt : ledgerMax;
  const w = computeWindow(opts, base, overlapDays, now);
  const explicit = opts.since || opts.until || opts.all || opts.reconcile;
  if (!explicit && prior?.pending) {
    if (prior.pending.from < w.from) w.from = prior.pending.from;
    if (prior.pending.to > w.to) w.to = prior.pending.to;
  }
  return w;
}

/**
 * Which kind of run discovers a recording that starts at `startAt` (issue #13;
 * PRD §13). Decided from the run's options and the same base the window was
 * computed from, so it never depends on what Plaud returns:
 *
 * - explicit options → `reconcile` / `all` / `range` (a backfill: first-seen
 *   lag measures when the owner ran it, not when Plaud had the recording);
 * - a plain pull with no earlier coverage → `initial` (also a backfill);
 * - a plain pull, but before its own overlap window — only listed because an
 *   unfinished earlier listing is being resumed → `resumed`;
 * - otherwise `ordinary`: the only kind whose first-seen lag bounds sync lag.
 */
export function discoveryKind(
  opts: Pick<PullOptions, "since" | "until" | "all" | "reconcile">,
  base: string | null,
  overlapDays: number,
  now: Date,
): (startAt: string) => FirstSeenBy {
  if (opts.reconcile) return () => "reconcile";
  if (opts.all) return () => "all";
  if (opts.since || opts.until) return () => "range";
  if (!base) return () => "initial";
  const ordinaryFrom = computeWindow({}, base, overlapDays, now).from;
  // The pinned MCP reads the window's dates as LOCAL days (PRD §4), so compare
  // the recording's local day, not its UTC date (Codex review of 93c9f53).
  return (startAt) => (localYmd(startAt) < ordinaryFrom ? "resumed" : "ordinary");
}

function blank(runId: string, kind: "pull" | "reconcile", startedAt: string, dryRun: boolean): PullReport {
  return {
    run: { id: runId, kind, startedAt, finishedAt: startedAt, window: null, dryRun },
    listed: 0,
    pages: 0,
    newIds: 0,
    adopted: 0,
    corrupt: 0,
    audio: { attempted: 0, ok: 0, failed: 0, urlRefreshed: 0 },
    text: { checked: 0, newlyPresent: 0, agedOut: 0, resolved: 0, errors: 0 },
    defects: 0,
    blockedHosts: [],
    errors: {},
    source: { requests: 0, rateLimited: 0, retries: 0 },
    sweep: { scanned: 0, rederived: 0, completed: 0, removed: 0, corrupt: 0, orphaned: 0, fellBack: 0, cleaned: 0 },
    outcome: "ok",
  };
}

/**
 * A reconciliation must cover the whole library, so a bound that would make a
 * clean result mean less than that is refused (Codex review of 3a7406e, F3).
 * `--since` and `--until` are allowed only with `--compare-only`, where they
 * scope the check (local days) and the report says so.
 */
export function reconcileOptionError(opts: PullOptions): string | null {
  if (opts.compareOnly && !opts.reconcile) return "--compare-only only works with --reconcile";
  if (!opts.reconcile) return null;
  if (opts.until && !opts.compareOnly) return "--reconcile always covers the whole library; --until is allowed only with --compare-only";
  if (opts.since && !opts.compareOnly) {
    return "--reconcile always covers the whole library; to check only recent recordings use --reconcile --compare-only --since <date>";
  }
  if (opts.dryRun && opts.compareOnly) return "--compare-only already writes nothing; drop --dry-run";
  return null;
}

export interface ReconcileComparison {
  /** True only when no scope was given: a clean result covers the whole library. */
  fullLibrary: boolean;
  scopeSince: string | null;
  /** Inclusive last local day of the scope (`--until`), or null. */
  scopeUntil: string | null;
  /** Listed by Plaud within the scope, and how many of those the archive holds. */
  listedInScope: number;
  archivedInScope: number;
  /** In Plaud, not in the archive: everywhere, then within the scope. */
  missing: number;
  missingInScope: number;
  missingByMonth: Record<string, number>;
  /** In the archive, no longer listed by Plaud (e.g. deleted there). */
  archivedNotListed: number;
  /** Index rows without a manifest plus manifests without an index row. */
  indexDisagreements: number;
  /** Recording folders whose manifest cannot be read / is missing: not counted as archived. */
  unreadableManifests: number;
  withoutManifest: number;
  /** Manifest parses but no retained revision verifies: not counted as archived. */
  unverifiable: number;
}

/**
 * `pull --reconcile --compare-only [--since D]`: list everything, compare with
 * the archive, write nothing. For an owner who archives only part of the
 * library (storage), `--since` scopes which missing recordings count as
 * defects; the result is labelled bounded and never claims a full-library
 * reconciliation. Exit 2 when anything in scope is missing.
 */
async function runCompare(
  opts: PullOptions,
  deps: PullDeps,
  report: PullReport,
  now: () => Date,
  log: (l: string) => void,
): Promise<{ exitCode: number; report: PullReport }> {
  const root = deps.cfg.archiveRoot;
  // Membership comes from the MANIFESTS (the authority, FR14c), read-only — a
  // stale index row must never hide a missing recording, nor a missing row
  // invent one (Codex review of a76bb6a, F3). The index is only compared.
  const scan = scanArchiveMembership(root);
  const archived = scan.ids;
  const ledger = existsSync(ledgerPath(root, deps.cfg.stateDir)) ? new Ledger(ledgerPath(root, deps.cfg.stateDir), { readonly: true }) : null;
  const indexed = ledger?.allIds() ?? new Set<string>();
  ledger?.close();
  let indexDisagreements = 0;
  for (const id of indexed) if (!archived.has(id)) indexDisagreements++;
  for (const id of archived) if (!indexed.has(id)) indexDisagreements++;
  const window = { from: EPOCH, to: addDays(day(now()), 1) };
  report.run.window = window;
  const cmp: ReconcileComparison = {
    fullLibrary: !opts.since && !opts.until,
    scopeSince: opts.since ?? null,
    scopeUntil: opts.until ?? null,
    listedInScope: 0,
    archivedInScope: 0,
    missing: 0,
    missingInScope: 0,
    missingByMonth: {},
    archivedNotListed: 0,
    indexDisagreements,
    unreadableManifests: scan.unreadable,
    withoutManifest: scan.withoutManifest,
    unverifiable: scan.unverifiable,
  };
  const listed = new Set<string>();
  const source = await deps.openSource();
  try {
    for await (const items of listPages(source, window)) {
      report.pages++;
      report.listed += items.length;
      for (const it of items) {
        if (listed.has(it.id)) continue;
        listed.add(it.id);
        // Days are LOCAL, like the MCP's own date filter (PRD §4): a
        // recording at 00:30 local time on the 15th is in --since <15th>
        // whatever its UTC date (Codex review of a76bb6a, F7).
        const ymd = localYmd(it.startAt);
        const inScope = (!opts.since || ymd >= opts.since) && (!opts.until || ymd <= opts.until);
        if (inScope) cmp.listedInScope++;
        if (archived.has(it.id)) {
          if (inScope) cmp.archivedInScope++;
          continue;
        }
        cmp.missing++;
        const mo = ymd.slice(0, 7);
        cmp.missingByMonth[mo] = (cmp.missingByMonth[mo] ?? 0) + 1;
        if (inScope) cmp.missingInScope++;
      }
    }
    for (const id of archived) if (!listed.has(id)) cmp.archivedNotListed++;
    report.comparison = cmp;
    report.defects = cmp.missingInScope;
  } catch (e) {
    report.outcome = e instanceof AuthError ? "auth" : "error";
    report.note = e instanceof AuthError ? e.message : `listing failed (${(e as { errorClass?: string }).errorClass ?? "error"})`;
  } finally {
    report.source = source.stats();
    await source.close();
  }
  report.run.finishedAt = now().toISOString();
  if (report.outcome !== "ok") {
    log(report.note ?? "compare failed");
    return { exitCode: report.outcome === "auth" ? EXIT.auth : EXIT.error, report };
  }
  const c = cmp;
  log(`compare only (nothing written): ${listed.size} in Plaud, ${archived.size} in the archive`);
  log(
    c.fullLibrary
      ? `  FULL-LIBRARY reconciliation: ${c.missing} recording(s) in Plaud are missing from the archive`
      : `  BOUNDED comparison (recordings ${c.scopeSince ? `on/after ${c.scopeSince}` : ""}${c.scopeSince && c.scopeUntil ? " and " : ""}${c.scopeUntil ? `on/before ${c.scopeUntil}` : ""}) — not a full-library reconciliation: ` +
          `${c.listedInScope} in Plaud in scope, ${c.archivedInScope} of them archived · ${c.missingInScope} missing in scope · ` +
          `${c.missing - c.missingInScope} outside it (not archived by choice)`,
  );
  if (c.missing) log(`  missing by month: ${Object.entries(c.missingByMonth).sort().map(([m, n]) => `${m} ${n}`).join(", ")}`);
  log(`  in the archive but no longer listed by Plaud: ${c.archivedNotListed}`);
  if (c.unreadableManifests || c.withoutManifest || c.unverifiable) {
    log(
      `  recording folders not counted as archived: ${c.unreadableManifests} unreadable manifest(s), ` +
        `${c.withoutManifest} without a manifest, ${c.unverifiable} with no revision that verifies`,
    );
  }
  if (c.indexDisagreements) {
    log(`  warning: the index disagrees with the archive for ${c.indexDisagreements} recording(s); the manifests were used. Run \`plaudport index rebuild\`.`);
  }
  return { exitCode: c.missingInScope > 0 ? EXIT.defects : EXIT.ok, report };
}

/** YYYY-MM-DD in this process's local time zone (the MCP child shares it). */
export function localYmd(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Which recordings the archive holds, from a READ-ONLY scan of the manifests.
 * A folder whose manifest is missing or unreadable is not counted as archived.
 */
export function scanArchiveMembership(root: string): {
  ids: Set<string>;
  unreadable: number;
  withoutManifest: number;
  unverifiable: number;
} {
  const ids = new Set<string>();
  let unreadable = 0;
  let withoutManifest = 0;
  let unverifiable = 0;
  for (const rel of listRecordingDirs(root)) {
    // readRecording only reads: it verifies current, then each retained
    // revision. A parseable manifest is not enough to count as archived —
    // some revision must verify (Codex review of 7c26e4b, F1).
    const r = readRecording(absDir(root, rel));
    if (r.status === "ok") ids.add(r.manifest.id);
    else if (r.status === "no-manifest") withoutManifest++;
    else if (r.reason === "manifest-unparseable") unreadable++;
    else unverifiable++;
  }
  return { ids, unreadable, withoutManifest, unverifiable };
}

/** Far beyond any real library (100 per page); reaching it is an error, not "done". */
export const MAX_LIST_PAGES = 10_000;

/**
 * Every page of a listing, newest-first, with two guards (Codex review of
 * a76bb6a, F6): a FULL page that brings no recording this listing has not seen
 * means the source is repeating itself, and reaching the page cap means the
 * listing never ended. Both throw, so no caller can treat a stalled or capped
 * listing as complete. Overlapping pages that still add something are fine.
 */
export async function* listPages(
  source: Pick<RecordingSource, "list">,
  window: { from: string; to: string },
  maxPages: number = MAX_LIST_PAGES,
): AsyncGenerator<RecordingSummary[]> {
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    if (page > maxPages) throw new SourceError(`listing did not end within ${maxPages} pages`, "listing_cap");
    const items = await source.list(window, { page, pageSize: PAGE_SIZE });
    let fresh = 0;
    for (const it of items) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        fresh++;
      }
    }
    if (items.length >= PAGE_SIZE && fresh === 0) {
      throw new SourceError(`listing stalled: page ${page} repeated recordings already listed`, "listing_stalled");
    }
    yield items;
    if (items.length < PAGE_SIZE) return;
  }
}

/** Which Plaud artifacts does a text fetch show as present / final-empty? */
export function observe(t: PlaudText): Partial<Record<Artifact, boolean | "absent" | "error">> {
  const b = (name: string) => t.transcript.find((x) => x.block === name);
  const has = (name: string): boolean | "error" => (b(name)?.status === "error" ? "error" : (b(name)?.items.length ?? 0) > 0);
  const hl = b("mark_memo");
  // A note counts only with a usable body. Metadata alone, or an entry whose
  // linked content failed to load (`data_content_error`), stays pending so a
  // later run fetches the real summary.
  const noteHas = (t.note ?? []).some((n) => {
    if (typeof n === "string") return n.trim().length > 0;
    if (n && typeof n === "object") {
      const c = (n as Record<string, unknown>).data_content;
      return typeof c === "string" && c.trim().length > 0;
    }
    return false;
  });
  return {
    transcript: has("transaction"),
    polish: has("transaction_polish"),
    outline: has("outline"),
    highlights: hl?.status === "error" ? "error" : hl?.items.length ? true : hl?.status === "empty" ? "absent" : false,
    note: t.noteError ? "error" : noteHas,
  };
}

const BLOCK_OF = { transcript: "transaction", polish: "transaction_polish", outline: "outline", highlights: "mark_memo" } as const;

function artifactBody(t: PlaudText, a: Artifact): string {
  const block = BLOCK_OF;
  const body = a === "note" ? t.note ?? [] : t.transcript.find((x) => x.block === block[a])?.items ?? [];
  // Defense in depth: the adapter strips signed links already.
  return JSON.stringify(stripSecrets(body), null, 2) + "\n";
}

export async function runPull(opts: PullOptions, deps: PullDeps): Promise<{ exitCode: number; report: PullReport }> {
  const now = deps.now ?? (() => new Date());
  const rand = deps.rand ?? Math.random;
  const log = deps.log ?? ((l: string) => console.log(l));
  const cfg = deps.cfg;
  const root = cfg.archiveRoot;
  const t0 = now();
  const kind = opts.reconcile ? "reconcile" : "pull";
  const runId = `${kind}-${t0.toISOString().replace(/[-:.]/g, "")}-${randomBytes(2).toString("hex")}`;
  const report = blank(runId, kind, t0.toISOString(), !!opts.dryRun);
  const bump = (cls: string) => (report.errors[cls] = (report.errors[cls] ?? 0) + 1);
  const invalid = reconcileOptionError(opts);
  if (invalid) {
    report.outcome = "error";
    report.note = invalid;
    log(invalid);
    return { exitCode: EXIT.error, report };
  }
  // Split layout: the state dir must be safe (resolved paths) and serve THIS
  // archive, before any command reads or writes it (Codex review of 03102c6, F2/F3).
  // Before ANY ledger or lock is opened, including --dry-run and
  // --compare-only (Codex review of dbf528c, F4).
  try {
    assertStateFor(root, cfg.stateDir);
  } catch (e) {
    if (!(e instanceof StateDirError)) throw e;
    report.outcome = e.claimed ? "busy" : "error";
    report.note = e.claimed ? `archive claimed by another writer: ${e.message}` : e.message;
    log(report.note);
    return { exitCode: e.claimed ? EXIT.busy : EXIT.error, report };
  }
  if (opts.reconcile && opts.compareOnly) return runCompare(opts, deps, report, now, log);
  const defectIds: string[] = [];
  const newIdList: string[] = [];

  // --- dry run: list and count, write nothing ---------------------------------
  if (opts.dryRun) {
    const ledger = existsSync(ledgerPath(root, deps.cfg.stateDir)) ? new Ledger(ledgerPath(root, deps.cfg.stateDir), { readonly: true }) : null;
    const known = ledger?.allIds() ?? new Set<string>();
    const window = plannedWindow(opts, readDiscoveryState(root), ledger?.maxStartAt() ?? null, cfg.overlapDays, t0);
    // Audio bytes per millisecond of recording, from what is already archived.
    const rate = ledger
      ? (ledger.db
          .prepare("SELECT SUM(audio_bytes) b, SUM(duration_ms) d FROM recordings WHERE audio_state='audio_ok' AND duration_ms > 0")
          .get() as { b: number | null; d: number | null })
      : null;
    // Recordings whose audio is already archived; everything else (new, or
    // indexed but pending/failed after an interrupted run) still needs disk.
    const audioOk = new Set(
      ledger ? (ledger.db.prepare("SELECT id FROM recordings WHERE audio_state='audio_ok'").all() as { id: string }[]).map((x) => x.id) : [],
    );
    ledger?.close();
    report.run.window = window;
    const source = await deps.openSource();
    // Diagnostic census (counts and field NAMES only, never ids or values): lets
    // the owner compare the listing with the Plaud app (G1/G1a) and spot shape
    // changes such as Plaud 4.0's.
    const seen = new Set<string>();
    const census: DryRunCensus = { distinct: 0, duplicates: 0, byYear: {}, byMonth: {}, fields: {}, flags: {}, durationMs: 0, newDurationMs: 0, estimatedNewAudioBytes: null };
    try {
      for await (const items of listPages(source, window)) {
        report.pages++;
        report.listed += items.length;
        for (const it of items) {
          if (seen.has(it.id)) {
            census.duplicates++;
            continue;
          }
          seen.add(it.id);
          if (!known.has(it.id)) report.newIds++;
          if (!audioOk.has(it.id)) census.newDurationMs += it.durationMs ?? 0;
          census.durationMs += it.durationMs ?? 0;
          const y = it.startAt.slice(0, 4);
          census.byYear[y] = (census.byYear[y] ?? 0) + 1;
          const mo = it.startAt.slice(0, 7);
          census.byMonth[mo] = (census.byMonth[mo] ?? 0) + 1;
          if (it.raw && typeof it.raw === "object") {
            for (const [k, v] of Object.entries(it.raw as Record<string, unknown>)) {
              census.fields[k] = (census.fields[k] ?? 0) + 1;
              // Booleans are flags, not content (e.g. Plaud 4.0's is_team_file).
              if (typeof v === "boolean") {
                const f = (census.flags[k] ??= { true: 0, false: 0 });
                f[String(v) as "true" | "false"]++;
              }
            }
          }
        }
      }
      census.distinct = seen.size;
      if (rate?.b && rate.d) census.estimatedNewAudioBytes = Math.round((rate.b / rate.d) * census.newDurationMs);
      report.census = census;
    } catch (e) {
      report.outcome = e instanceof AuthError ? "auth" : "error";
      report.note = e instanceof AuthError ? e.message : `listing failed (${(e as { errorClass?: string }).errorClass ?? "error"})`;
    } finally {
      report.source = source.stats();
      await source.close();
    }
    report.run.finishedAt = now().toISOString();
    log(`dry run: ${report.listed} listed over ${report.pages} page(s), ${report.newIds} not yet in the archive (window ${window.from} → ${window.to})`);
    if (report.census) {
      const c = report.census;
      log(`  distinct recordings: ${c.distinct} · duplicates across pages: ${c.duplicates}`);
      log(`  by year (start_at, UTC): ${Object.entries(c.byYear).sort().map(([y, n]) => `${y} ${n}`).join(", ") || "—"}`);
      log(`  by month: ${Object.entries(c.byMonth).sort().map(([m, n]) => `${m} ${n}`).join(", ") || "—"}`);
      log(`  listing fields: ${Object.entries(c.fields).sort().map(([k, n]) => (n === c.distinct ? k : `${k} (${n})`)).join(", ") || "—"}`);
      for (const [k, f] of Object.entries(c.flags).sort()) log(`  ${k}: true ${f.true} · false ${f.false}`);
      const h = (ms: number) => (ms / 3_600_000).toFixed(1);
      log(`  recorded time: ${h(c.durationMs)} h listed · ${h(c.newDurationMs)} h without archived audio`);
      log(
        c.estimatedNewAudioBytes === null
          ? "  disk estimate: archive some audio first (e.g. one day) to measure size per hour"
          : `  disk estimate for the rest: ~${(c.estimatedNewAudioBytes / 1e9).toFixed(1)} GB of audio (from the size per hour of audio already archived)`,
      );
    }
    return { exitCode: report.outcome === "auth" ? EXIT.auth : report.outcome === "error" ? EXIT.error : EXIT.ok, report };
  }

  // --- 0. lock ---------------------------------------------------------------------
  ensureDirDurable(root);
  let lock: ArchiveLock | null;
  try {
    lock = ArchiveLock.tryAcquire(root, t0, cfg.stateDir);
  } catch (e) {
    if (e instanceof StateDirError) {
      report.outcome = "error";
      report.note = e.message;
      log(e.message);
      return { exitCode: EXIT.error, report };
    }
    if (!(e instanceof ArchiveClaimedError)) throw e;
    report.outcome = "busy";
    report.note = `archive claimed by another writer: ${e.message}`;
    log(report.note);
    return { exitCode: EXIT.busy, report };
  }
  if (!lock) {
    report.outcome = "busy";
    report.note = "archive busy: another PlaudPort process holds the archive lock";
    log(report.note);
    return { exitCode: EXIT.busy, report };
  }
  const ledger = new Ledger(ledgerPath(root, cfg.stateDir));
  ledger.startRun(runId, kind, t0.toISOString());
  let source: RecordingSource | null = null;
  try {
    // --- 0b. startup reconcile --------------------------------------------------
    const sw = sweepArchive(root, ledger, lock, { now: t0 });
    report.sweep = { ...sw, corrupt: sw.corrupt.length, fellBack: sw.fellBack.length, orphaned: sw.orphaned.length };
    // Ids whose folder exists but is orphaned or corrupt: discovery must never
    // initialize them anywhere else (e.g. after Plaud moves start_at into
    // another month), or the same recording would be downloaded twice
    // (Codex review of a76bb6a, F5). The dir name IS the recording id.
    const quarantined = new Set([...sw.orphaned, ...sw.corrupt].map((rel) => rel.split("/").pop()!));
    if (sw.orphaned.length) {
      log(
        `warning: ${sw.orphaned.length} recording folder(s) have audio or revisions but no manifest.json (e.g. a partial restore). ` +
          "They are left untouched and not indexed; restore their manifest.json from backup.",
      );
    }
    if (sw.corrupt.length) log(`warning: ${sw.corrupt.length} corrupt recording(s) excluded from the index (see report)`);
    if (sw.fellBack.length) log(`warning: manifest-mismatch on ${sw.fellBack.length} recording(s); using the previous revision`);

    // --recheck-text: reopen absent artifacts before selection.
    if (opts.recheckText) {
      const ids = opts.recheckText === "all" ? [...ledger.allIds()] : opts.recheckText;
      for (const id of ids) {
        const row = ledger.get(id);
        if (!row) continue;
        const dir = absDir(root, row.dir);
        const r = readReconciled(dir, t0);
        if (r.status !== "ok") continue;
        const arts = reopenAbsent(r.manifest.states.artifacts);
        const bundle = deriveBundle(arts);
        if (bundle === r.manifest.states.textBundle && bundle !== "plaud_text_pending") continue;
        const m: Manifest = { ...r.manifest, states: { ...r.manifest.states, artifacts: arts, textBundle: bundle, textPendingSince: t0.toISOString() } };
        commitManifest(dir, m);
        ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
      }
    }

    source = await deps.openSource();

    // --- 1. window ----------------------------------------------------------------
    // From what a COMPLETED listing covered, not the ledger's newest recording
    // (an interrupted listing saves its newest items first). An unfinished
    // earlier listing is resumed by widening an ordinary window to include it.
    const prior = readDiscoveryState(root);
    const ledgerMax = ledger.maxStartAt();
    const window = plannedWindow(opts, prior, ledgerMax, cfg.overlapDays, t0);
    report.run.window = window;
    const kindOf = discoveryKind(opts, prior ? prior.coveredMaxStartAt : ledgerMax, cfg.overlapDays, t0);
    const knownAtStart = ledger.allIds();
    let state: DiscoveryState = prior ?? { schema: 1, coveredMaxStartAt: null, pending: null };
    state = withPending(state, window);
    writeDiscoveryState(root, state);
    let listedMax: string | null = null;

    // --- 2. discovery, manifest-first ----------------------------------------------
    for await (const items of listPages(source, window)) {
      report.pages++;
      report.listed += items.length;
      for (const it of items) {
        if (!listedMax || it.startAt > listedMax) listedMax = it.startAt;
        const isNew = !knownAtStart.has(it.id);
        if (isNew && opts.reconcile) {
          report.defects++;
          defectIds.push(it.id);
          ledger.addDefect(runId, it.id, it.startAt, it.createdAt, t0.toISOString());
        }
        const outcome = discover(root, ledger, it, now(), kindOf(it.startAt), quarantined);
        if (outcome === "corrupt" || outcome === "orphaned") report.corrupt++;
        else if (outcome === "initialized") {
          report.newIds++;
          newIdList.push(it.id);
        } else report.adopted++;
      }
    }
    // The listing ran to the end (listPages throws on a stall or the page cap,
    // leaving the pending range for the next run): only now does the base advance.
    writeDiscoveryState(root, afterComplete(state, window, listedMax));
    if (report.defects) log(`WARN discovery defect: ${report.defects} recording(s) in Plaud were missing from the ledger (FR1d); now archived`);

    // --- 3. audio ----------------------------------------------------------------------
    const detailCache = new Map<string, RecordingDetail>();
    for (const row of ledger.audioDue(now())) {
      report.audio.attempted++;
      const dir = absDir(root, row.dir);
      const r = readReconciled(dir, now());
      if (r.status !== "ok") continue;
      const res = await fetchAudio(source, row.id, dir, deps, cfg, now, report);
      let m = r.manifest;
      if (res.ok) {
        if (res.detail) detailCache.set(row.id, res.detail);
        const at = now();
        m = {
          ...m,
          audio: { file: AUDIO, bytes: res.bytes, sha256: res.sha256, fetchedAt: at.toISOString() },
          states: { ...m.states, audio: nextAudio(m.states.audio, { kind: "download_ok" }, at, rand()) },
        };
        // Persist get_file's sanitized details with the audio, as a revision
        // carrying the verified files forward, so later text revisions inherit
        // them instead of `detail: null` (private re-review of 26b65cb, F6).
        if (res.detail) {
          const files: RevisionFiles = readRevisionFiles(dir, r.rev);
          const prevMeta = readMeta(dir, r.rev);
          const meta = buildMeta(
            factsOf(m),
            m.dir,
            prevMeta?.listing ?? null,
            res.detail.rawDetail,
            { firstSeenAt: m.firstSeenAt, firstSeenBy: m.firstSeenBy, lastSeenAt: m.lastSeenAt, audio: m.states.audio, textPendingSince: m.states.textPendingSince, artifacts: m.states.artifacts },
            at,
          );
          files[META] = JSON.stringify(meta, null, 2) + "\n";
          m = withRevision(m, writeRevision(dir, files, at), cfg.revisionHistory, r.rev);
        }
        commitAudio(dir, join(dir, `${AUDIO}.part`), m); // audio durable before the manifest that records it
        report.audio.ok++;
      } else {
        bump(res.errorClass);
        let audio = nextAudio(m.states.audio, { kind: "download_failed", errorClass: res.errorClass }, now(), rand());
        // A refused host or non-HTTPS URL is configuration, not a flaky
        // network: once the owner fixes it, the very next run should retry.
        if (CONFIG_ERRORS.has(res.errorClass)) audio = { ...audio, nextRetryAt: null };
        m = { ...m, states: { ...m.states, audio } };
        commitManifest(dir, m);
        report.audio.failed++;
      }
      ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
    }

    // --- 4. Plaud text, per artifact ---------------------------------------------------
    // Never-checked bundles first, then least-recently-checked (fair rotation
    // under the per-run cap). Aging out is free (no fetch) but only for a
    // bundle that has been checked at least once: nothing is declared absent
    // without having been asked for.
    let fetches = 0;
    for (const row of ledger.textPending()) {
      const dir = absDir(root, row.dir);
      const at = now();
      const r = readReconciled(dir, at);
      if (r.status !== "ok") continue;
      let m = r.manifest;
      const overdue = pastTextDeadline(m.states.textPendingSince, at, cfg.textTimeoutDays);
      if (overdue && allPendingChecked(m.states.artifacts)) {
        const arts = applyTextCheck(m.states.artifacts, { pastDeadline: true }, at);
        report.text.agedOut++;
        m = { ...m, states: { ...m.states, artifacts: arts, textBundle: deriveBundle(arts) } };
      } else {
        if (fetches >= cfg.textChecksPerRun) continue;
        fetches++;
        report.text.checked++;
        m = { ...m, states: { ...m.states, textLastAttemptAt: at.toISOString() } };
        let t: PlaudText;
        try {
          // Fetch only what is still pending (one get_transcript per block,
          // one get_note): a bundle waiting on its highlights alone costs one call.
          const pend = ARTIFACTS.filter((a) => m.states.artifacts[a].state === "pending");
          t = await source.text(row.id, {
            blocks: pend.filter((a) => a !== "note").map((a) => BLOCK_OF[a as Exclude<Artifact, "note">]),
            note: pend.includes("note"),
          });
        } catch (e) {
          if (stopsRun(e)) throw e;
          report.text.errors++;
          bump((e as { errorClass?: string }).errorClass ?? "text_error");
          // Record the attempt (rotation) without counting it as a check
          // (no lastCheckedAt), so a failure never ages anything out.
          commitManifest(dir, m);
          ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
          continue;
        }
        const seen = observe(t);
        for (const h of t.blockedHosts ?? []) if (!report.blockedHosts.includes(h)) report.blockedHosts.push(h);
        const failedPieces = [...t.transcript.filter((b) => b.status === "error").map((b) => b.errorClass ?? "text_error"), ...(t.noteError ? [t.noteError] : [])];
        if (failedPieces.length) {
          // Some pieces failed; the rest are still saved below.
          report.text.errors++;
          for (const c of failedPieces) bump(c);
        }
        const fresh = ARTIFACTS.filter((a) => m.states.artifacts[a].state === "pending" && seen[a] === true);
        let presentRev: string | null = null;
        if (fresh.length) {
          const files: RevisionFiles = readRevisionFiles(dir, r.rev);
          const prevMeta = readMeta(dir, r.rev);
          for (const a of fresh) files[ARTIFACT_FILE[a]] = artifactBody(t, a);
          const nextRevName = allocateRev(dir);
          const arts = applyTextCheck(m.states.artifacts, { pastDeadline: false, observed: seen, presentRev: nextRevName }, at);
          const meta = buildMeta(
            factsOf(m),
            m.dir,
            prevMeta?.listing ?? null,
            detailCache.get(row.id)?.rawDetail ?? prevMeta?.detail ?? null,
            { firstSeenAt: m.firstSeenAt, firstSeenBy: m.firstSeenBy, lastSeenAt: m.lastSeenAt, audio: m.states.audio, textPendingSince: m.states.textPendingSince, artifacts: arts },
            at,
          );
          files[META] = JSON.stringify(meta, null, 2) + "\n";
          const entry = writeRevision(dir, files, at, nextRevName);
          presentRev = entry.rev;
          m = withRevision({ ...m, states: { ...m.states, artifacts: arts, textBundle: deriveBundle(arts) } }, entry, cfg.revisionHistory, r.rev);
          report.text.newlyPresent += fresh.length;
        } else {
          const arts = applyTextCheck(m.states.artifacts, { pastDeadline: false, observed: seen, presentRev }, at);
          m = { ...m, states: { ...m.states, artifacts: arts, textBundle: deriveBundle(arts) } };
        }
        if (overdue) {
          // Its one guaranteed check is done; whatever is still pending ages out.
          const arts = applyTextCheck(m.states.artifacts, { pastDeadline: true }, at);
          if (ARTIFACTS.some((a) => m.states.artifacts[a].state !== arts[a].state)) report.text.agedOut++;
          m = { ...m, states: { ...m.states, artifacts: arts, textBundle: deriveBundle(arts) } };
        }
      }
      commitManifest(dir, m);
      cleanupRecording(dir, m, at);
      if (m.states.textBundle !== "plaud_text_pending") report.text.resolved++;
      ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
    }
  } catch (e) {
    if (e instanceof AuthError) {
      report.outcome = "auth";
      report.note = e.message;
    } else {
      report.outcome = "error";
      report.note =
        `pull failed (${(e as { errorClass?: string }).errorClass ?? (e as Error).name})` +
        (e instanceof SourceClosedError ? " — Plaud's MCP process stopped; what was saved is kept, run pull again to continue" : "");
      bump((e as { errorClass?: string }).errorClass ?? "internal");
      if (process.env.PLAUDPORT_DEBUG === "1") console.error(e);
    }
    log(report.note);
  } finally {
    if (source) {
      report.source = source.stats();
      await source.close();
    }
    report.run.finishedAt = now().toISOString();
    if (deps.revealIds) report.samples = { defects: defectIds, newIds: newIdList };
    const reportPath = writeReport(root, cfg.stateDir, report);
    ledger.finishRun(runId, {
      finished_at: report.run.finishedAt,
      window_from: report.run.window?.from ?? null,
      window_to: report.run.window?.to ?? null,
      listed: report.listed,
      new_ids: report.newIds,
      audio_ok: report.audio.ok,
      audio_failed: report.audio.failed,
      text_resolved: report.text.resolved,
      defects: report.defects,
      report_path: reportPath,
    });
    ledger.close();
    lock.release();
  }

  for (const h of report.blockedHosts) {
    log(`host ${h} (Plaud audio or linked note/transcript content) is not in PLAUD_ALLOWED_HOSTS — add it to .env deliberately if it is Plaud's storage, then pull again`);
  }
  log(
    `${kind}: listed ${report.listed} (${report.pages} page(s)), new ${report.newIds}, ` +
      `audio ${report.audio.ok} ok / ${report.audio.failed} failed, ` +
      `text +${report.text.newlyPresent} artifact(s), ${report.text.resolved} bundle(s) resolved` +
      (report.defects ? `, ${report.defects} DEFECT(S)` : "") +
      ` · ${report.source.requests} request(s), ${report.source.rateLimited} rate-limited`,
  );
  const exitCode =
    report.outcome === "auth" ? EXIT.auth : report.outcome === "error" ? EXIT.error : report.defects > 0 ? EXIT.defects : EXIT.ok;
  return { exitCode, report };
}

// --- helpers ------------------------------------------------------------------------

function factsOf(m: Manifest) {
  return { id: m.id, startAt: m.startAt, createdAt: m.createdAt, durationMs: m.durationMs, name: m.name, serialNumber: m.serialNumber };
}

function readMeta(dir: string, rev: { rev: string; artifacts: Record<string, string> }): MetaDoc | null {
  const b = readRevisionFile(dir, rev as never, META);
  if (!b) return null;
  try {
    return JSON.parse(b.toString("utf8")) as MetaDoc;
  } catch {
    return null;
  }
}

/**
 * Read a recording; if the read fell back to an older revision, reopen the
 * artifacts only the unverifiable revision held and commit that, so no step
 * (discovery, audio, text, recheck) indexes or carries forward a `present`
 * artifact whose file is gone (FR14b; private review of 95fcf41, finding 2).
 */
function readReconciled(dir: string, at: Date): ReadResult {
  const r = readRecording(dir);
  if (r.status !== "ok" || !r.fellBack) return r;
  const fixed = reconcileManifestWithRevision(r.manifest, r.rev, at);
  if (!fixed) return r;
  commitManifest(dir, fixed);
  return { ...r, manifest: fixed };
}

/** §6 step 0 for one listed item. */
function discover(
  root: string,
  ledger: Ledger,
  it: RecordingSummary,
  at: Date,
  firstSeenBy: FirstSeenBy,
  quarantined: ReadonlySet<string> = new Set(),
): "initialized" | "adopted" | "corrupt" | "orphaned" {
  const row = ledger.get(it.id);
  if (!row && quarantined.has(it.id)) return "orphaned"; // its folder exists elsewhere; never a second copy
  const rel = row?.dir ?? recordingRelDir(it.id, it.startAt);
  const dir = absDir(root, rel);
  const facts = { id: it.id, startAt: it.startAt, createdAt: it.createdAt, durationMs: it.durationMs, name: it.name, serialNumber: it.serialNumber };

  if (existsSync(dir)) {
    let r = readReconciled(dir, at);
    if (r.status === "no-manifest") {
      const done = completeInterruptedInit(dir); // from meta.json, or removed if empty
      if (done.kind === "removed") return init();
      if (done.kind === "orphaned") return "orphaned"; // never re-initialize over archived audio
      r = readReconciled(dir, at);
    }
    if (r.status === "corrupt") return "corrupt";
    if (r.status !== "ok") return init();
    // Adopt: never re-initialize. Refresh Plaud's mutable facts (e.g. a late AI
    // title) and last-seen, as a manifest-only swap.
    let m = r.manifest;
    const changed = m.name !== it.name || m.durationMs !== it.durationMs || m.createdAt !== it.createdAt;
    const stale = at.getTime() - Date.parse(m.lastSeenAt) >= LAST_SEEN_REFRESH_MS;
    if (changed || stale) {
      m = { ...m, name: it.name, durationMs: it.durationMs, createdAt: it.createdAt, lastSeenAt: at.toISOString() };
      commitManifest(dir, m);
    }
    ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
    return "adopted";
  }
  return init();

  function init(): "initialized" {
    const m = initializeRecording(root, { facts, rel, listing: it.raw, now: at, audio: initialAudio(), artifacts: initialArtifacts(), firstSeenBy });
    ledger.upsertFromManifest(m, sha256(readFileSync(join(dir, "manifest.json"))));
    return "initialized";
  }
}

/**
 * Failures that are about the source, not the recording being fetched: the run
 * stops, and no recording is charged an attempt or a text error for them.
 */
function stopsRun(e: unknown): boolean {
  return e instanceof AuthError || e instanceof SourceClosedError;
}

type AudioResult = { ok: true; bytes: number; sha256: string; detail: RecordingDetail | null } | { ok: false; errorClass: string };

/**
 * One download attempt, with FR1c's expired-URL rule: a URL older than 23 h,
 * or one S3 rejects with 403, is re-fetched once and is NOT an attempt. Only a
 * failure with a fresh URL counts.
 */
async function fetchAudio(
  source: RecordingSource,
  id: string,
  dir: string,
  deps: PullDeps,
  cfg: PipelineConfig,
  now: () => Date,
  report: PullReport,
): Promise<AudioResult> {
  let detail: RecordingDetail;
  try {
    detail = await source.detail(id);
  } catch (e) {
    if (stopsRun(e)) throw e;
    return { ok: false, errorClass: (e as { errorClass?: string }).errorClass ?? "detail_error" };
  }
  let refreshed = false;
  const refresh = async (): Promise<boolean> => {
    if (refreshed) return false;
    refreshed = true;
    report.audio.urlRefreshed++;
    try {
      detail = await source.detail(id);
      return true;
    } catch (e) {
      if (stopsRun(e)) throw e;
      return false;
    }
  };
  if (detail.audioUrl && urlNeedsRefresh(detail.audioUrlIssuedAt, now(), cfg.debugUrlAgeHours)) {
    if (!(await refresh())) return { ok: false, errorClass: "detail_error" };
  }
  for (;;) {
    if (!detail.audioUrl) return { ok: false, errorClass: "no_audio_url" };
    try {
      const r = await downloadToPart(detail.audioUrl, join(dir, `${AUDIO}.part`), {
        isAllowedHost: deps.isAllowedHost,
        idleTimeoutMs: deps.downloadIdleTimeoutMs ?? 60_000,
      });
      return { ok: true, bytes: r.bytes, sha256: r.sha256, detail };
    } catch (e) {
      if (e instanceof DownloadError && e.status === 403 && !refreshed) {
        if (await refresh()) continue; // expired presigned URL: not an attempt
      }
      if (e instanceof DownloadError && e.errorClass === "host_not_allowed" && e.host && !report.blockedHosts.includes(e.host)) {
        report.blockedHosts.push(e.host); // a storage hostname, not a credential
      }
      return { ok: false, errorClass: e instanceof DownloadError ? e.errorClass : "download_error" };
    }
  }
}

function writeReport(root: string, stateDir: string, report: PullReport): string | null {
  try {
    const dir = reportsDir(root, stateDir);
    TEST_HOOKS.beforeWriteReport?.();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The real destination, checked after mkdir (a symlinked reports/ —
    // live, dangling, or planted mid-run — must not carry the report into
    // the archive or a synced folder): Codex review of b0c6605, F1.
    const home = TEST_HOOKS.home ?? homedir();
    if (
      lstatSync(dir).isSymbolicLink() ||
      !isWithin(stateDir, dir) ||
      (isSplit(root, stateDir) && isWithin(root, dir)) ||
      maybeSynced(dir, home)
    ) {
      return null;
    }
    const p = join(dir, `${report.run.id}.json`);
    writeExclusive(p, JSON.stringify(report, null, 2) + "\n", 0o600); // no symlink followed; no truncated report left
    return p;
  } catch {
    return null;
  }
}
