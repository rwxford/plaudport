# P0 exit gate — results

Milestone P0 of [`PRD-PIPELINE.md`](PRD-PIPELINE.md) §9; checklist from
[`P0-PLAN.md`](P0-PLAN.md) §9. Evidence classes per `CLAUDE.md` §3a:
**(a)** automated, **(b)** live-account, **(c)** calibration. Counts only —
never recording ids, titles or transcript text. A check not yet run is
**pending**, with who runs it; a simulated check never stands in for a live one.

**Status: automated checks pass; every live-account check is pending (owner).**

| # | Check | Class | Status | Evidence |
|---|---|---|---|---|
| G1 | `pull --all --dry-run` lists the whole library; total = Plaud web count | b | **open — counts disagree** (2026-12-09, owner): investigating | listed: 1,100 over 12 pages (11 full + 1 empty) · web "My files → Recordings": 1,001 · all 1,100 have a 2026 `start_at` — correct: the owner started using Plaud in May 2026 (the plan's F4 "library since mid-2025" was wrong) · new 4.0 fields `is_team_file`, `contributed_at`. Census 2026-12-09 (later, after new recordings): 1,116 listed and distinct, `is_team_file` true on **0** — so Team Files do **not** explain the gap; months 2026-05…12; 812.5 h recorded. Next suspect: recordings in Trash (owner to check) |
| G1a | Same via the local `@plaud-ai/mcp` process confirms filtered paging (F2) | b | **distinctness: pass** (2026-12-09, owner) | 1,100 distinct ids, 0 duplicates across 12 pages (0.3.14, legacy route) |
| G1c | Real `pull --all`; `audio_ok` count = listed (minus audio-less); `report --verify-audio 20` all match | b (+a) | **(a) pass** on the fake (`pull.test.ts`, demo step 7) · **(b) pending** — owner | audio_ok: — / listed: — · sample: —/— |
| G2 | Dense day (≥ 10): `pull --since D --until D --dry-run` = web count for D | b | **pending** — owner picks D | listed: — · web: — |
| G3 | Expired URL. (a) `PLAUDPORT_DEBUG_URL_AGE_HOURS=25` → refresh, attempts 0; (b) a real URL kept past 24 h → storage refuses it (403) → a refreshed URL downloads the archived bytes | a + b | **(a) pass** (`pull.test.ts`: forced age and a real 403 from the fake; the helper itself: `gate/g3b.test.ts`) · **(b) pending** — owner: `plaudport gate g3b start` after the first pull, `plaudport gate g3b finish` ≥ 24 h later | (b): paste the `finish` output — refused (HTTP —), refreshed download yes/no, sha256 matches yes/no |
| G4 | Transcript-less recording lands `plaud_text_pending`, later resolves | b | **(a) pass** on the fake · **(b) pending** — owner, two runs ≥ 10 min apart | before: — · after: — |
| G5 | Late-synced recording (device offline a day) discovered by the overlap window | b | **(a) pass** on the fake · **(b) pending** — owner, needs one day | created − start: — h (from `report --lag`) |
| G6 | `pull --reconcile` reports 0 defects after G1 | b | **(a) pass** on the fake · **(b) pending** — owner | defects: — |
| G7 | `index rebuild` reproduces the derived tables (`recordings`, `recording_artifacts`, `sync_lag_samples`) | a + b | **(a) pass** (`ledger.test.ts`, demo step 7) · **(b) pending** — owner, after G1c | dump diff: — |
| G8 | Every automated test (T2–T11) green in CI | a | pass locally (`npm test`, `npm run demo`); CI: see the PR | — |

## Plaud 4.0 (found 2026-12-09)

Plaud shipped 4.0 (desktop 4.3) after the plan was approved, and
`@plaud-ai/mcp` moved from the pinned 0.3.14 to 0.3.18 (2026-11-30 → 12-07).
The new versions add a V2 recording service (`list_recordings` with cursors,
`get_recording`, `read_content`, folders via `list_folder`/`get_node`, a
`get_changes` feed, Team Files, and write tools) and call the tools P0 uses
(`list_files`, `get_file`, `get_transcript`, `get_note`) **legacy**: they keep
working on the old authorization, but a 4.0-upgraded login may be refused with
"use list_recordings instead". On 2026-12-09 the pinned 0.3.14 still listed the
library (G1 above), so the legacy route works today. Whether audio, transcripts
and notes still read correctly on 4.0 data is unverified (a one-day real pull
answers it). The PRD §4 assumptions need revisiting before P0 can close; see
the owner question in PR #12.

## Also to record during the live run

- **R2 — refresh-token lifetime.** `plaudport doctor` prints the refresh
  token's expiry date after `login`; record it here, and the date of the
  first `AuthError` (exit 4) if one happens.
- **Audio host — found 2026-12-09.** The first live pull (one day, 8
  recordings) refused all 8 downloads: `get_file`'s presigned audio comes from
  `prod-plaud-content-storage.s3-accelerate.amazonaws.com`. Added to the
  default allowlist and `.env.example`; a refused host now retries on the next
  run instead of backing off. Same run: transcript, polished transcript,
  outline and note were **present on 8/8** (Plaud text reads on 4.0 data);
  highlights still pending. Retry after the fix (2026-12-09, owner): **audio 8/8
  ok, `report --verify-audio 8` 8/8 match**, 17 requests for the run (41
  before re-checks fetched only pending artifacts). Archive size for the 8:
  248 MB (~31 MB per recording) — a whole-library backfill (~1,100) likely
  exceeds the 12.9 GB free on the owner's Mac; `--dry-run` now estimates it
  from recorded hours: **~44.5 GB** for the remaining 807.8 h (measured
  ~55 MB per recorded hour). G1c (full backfill) is blocked on storage. **Owner
  decision 2026-12-10:** archive from **2026-11-15** for now (no external
  drive; 2026-11-01 onward was ~10 GB, too close to the free space);
  recordings before that stay in Plaud. G1c is therefore run on the
  2026-11-15 → present range and recorded as **partial**; the full-library backfill stays pending until storage exists.
- **Rate limits (R3).** `report` prints requests and 429s for the last run.

## Pending by design (class c)

Overlap window (14 d) and text timeout (7 d) calibration: measurement
installed (`report --lag`); decision at 30 days of samples or P6, whichever is
first. Restore verification (FR14d) is P5.
