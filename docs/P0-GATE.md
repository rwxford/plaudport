# P0 exit gate — results

Milestone P0 of [`PRD-PIPELINE.md`](PRD-PIPELINE.md) §9; checklist from
[`P0-PLAN.md`](P0-PLAN.md) §9. Evidence classes per `CLAUDE.md` §3a:
**(a)** automated, **(b)** live-account, **(c)** calibration. Counts only —
never recording ids, titles or transcript text. A check not yet run is
**pending**, with who runs it; a simulated check never stands in for a live one.

**Status: automated checks pass. Live-account: G1 provisional; G1a, G2, G3b, G4, G5, G7 pass; G1c and G6 pass on the archived range (2026-11-15 onward), with the full library pending (owner): O9 is answered (2026-12-22), and the full-library backfill has not been run. The iCloud storage workflow pilot (D9) passed across PR #15 head `79633e7` (2026-12-14: P2, P3, the initial P6 offload) and merged `main` `01f77db` (2026-12-15: P1, P4–P10); it proves the split-state storage workflow only, not G1, G1c or G6.**

| # | Check | Class | Status | Evidence |
|---|---|---|---|---|
| G1 | `pull --all --dry-run` lists the whole library; total = Plaud web count | b | **provisional pass** (2026-12-10, owner) — 1 recording unexplained; final once explained or the criterion is revised | listed **1,117** (12 pages, 0 duplicates) vs **1,118** = the sum of the counts Plaud shows on all 20 folders under My files, read minutes apart. The earlier "gap" (1,100 vs 1,001; 1,117 vs 1,018) compared against the Recordings folder alone; the other 19 folders hold the rest. **Residual 1 is not yet explained** (candidates: Plaud's built-in sample recording, or a recording synced between the two counts) — to settle it, read the folder counts and run `--all --dry-run` back to back. Trash (emptied) and Team Files (0) ruled out on the way. The listing carries no folder field, so the archive does not mirror folders (question for a later milestone). |
| G1a | Same via the local `@plaud-ai/mcp` process confirms filtered paging (F2) | b | **distinctness: pass** (2026-12-09, owner) | 1,100 distinct ids, 0 duplicates across 12 pages (0.3.14, legacy route) |
| G1c | Real `pull --all`; `audio_ok` count = listed (minus audio-less); `report --verify-audio 20` all match | b (+a) | **(a) pass** on the fake · **(b) partial pass** (2026-12-10, owner): range 2026-11-15 → present only (storage; see below) · full library **pending** storage | 151 listed / **151 audio_ok**, 0 failed · sample re-hash **20/20** · 2.8 GB for 151 (~19 MB each) |
| G2 | Dense day (≥ 10): `pull --since D --until D --dry-run` = web count for D | b | **pass** (2026-12-11, owner) | D = 2026-12-07: listing **11** (1 page, 0 duplicates, 4.6 h recorded) vs Plaud web **11** across all folders (10 in Recordings, 1 in Personal; owner via Claude in Chrome, read-only), durations totalling 4 h 34 m; no recordings near the day boundary. The owner's first manual count (8) missed three because the web Recordings list is not reliably date-sorted (three Dec 7 items sat at the bottom of its 1,023 rows) and one was in Personal. |
| G3 | Expired URL. (a) `PLAUDPORT_DEBUG_URL_AGE_HOURS=25` → refresh, attempts 0; (b) a real URL kept past 24 h → storage refuses it (403) → a refreshed URL downloads the archived bytes | a + b | **(a) pass** (`pull.test.ts`: forced age and a real 403 from the fake; the helper itself: `gate/g3b.test.ts`) · **(b) pass** (owner, 2026-12-11) | (b) `gate g3b finish`: kept URL age 24.7 h · expired URL **refused by storage (HTTP 403)** · refreshed URL **downloaded** · sha256 **matches** the archived audio → **G3b PASS** |
| G4 | Transcript-less recording lands `plaud_text_pending` and later resolves | b | **pass** (2026-12-10 → 12-11, owner) | 2026-12-10 first pull: transcript pending on 16 of 151; 2026-12-11 ordinary pull: pending on **4 of 155** — the others' transcripts were collected on later pulls (text +18 artifacts, 3 bundles resolved that run) |
| G5 | Late-synced recording discovered by the overlap window (criterion amended 2026-12-12, owner — see note below) | b | **(a) pass** on the fake · **(b) pass** (2026-12-12, owner) | One of the owner's offline test recordings was **absent** from an ordinary `pull` (no `--since`) run ~27.6 h after it started, although that same listing already contained **2** recordings from the same day that started *after* it. The next ordinary `pull`, 17 min later, discovered it (new 2, audio 2/2 ok) **27.9 h** after it started, inside the 14-day overlap window. A high-water-mark cursor (FR1a) would have skipped it: newer recordings had already been seen. Evidence from the ledger's `sync_lag_samples` (`start_at`, `first_seen_at`); `first_seen_at` is carried in the manifest from the first listing that saw the id, so a later run does not reset it. |
| G6 | `pull --reconcile` reports 0 defects after G1 | b | **bounded pass on `6416ec7`** (compare-only unchanged since); full-library pending storage — owner. While the archive covers only 2026-11-15 onward (storage), run `pull --reconcile --compare-only --since 2026-11-15`: it writes nothing and is recorded as a **bounded** comparison, not a full-library reconciliation (a plain `--reconcile` would download every pre-11-15 recording). The full-library G6 stays pending until storage allows the backfill. | **Bounded rerun 2026-12-11 on head `6416ec7` (owner): pass** — right after an ordinary pull (2 new December recordings archived): 1,123 in Plaud, 157 archived (all verify) · **0 missing in scope** · 966 outside it by choice · **0** archived-but-no-longer-listed. (A compare run immediately after the pull stopped with `listing failed (rate_limited)` and gave no result, as designed; the rerun a minute later passed. A compare before that pull correctly reported the 2 not-yet-pulled recordings.) Compare-only code is unchanged after `6416ec7`. **Earlier evidence for `fa6ee32` (kept as recorded):** bounded rerun 2026-12-11 (owner): pass — 1,121 in Plaud, 155 archived · **0 missing in scope** (on/after 2026-11-15) · 966 outside it by choice · **0** archived-but-no-longer-listed. Full-library G6 pending storage. Superseded first run (before the Codex `a76bb6a` fixes): the comparison changed after it (manifest-based membership, local day scope, stall detection: Codex review of `a76bb6a` F3, F6, F7), so the owner reruns the same command on the new head before G6 is counted. Earlier result: `--reconcile --compare-only --since 2026-11-15`: 1,117 in Plaud, 151 archived · **0 missing in scope** · 966 outside it by choice (2026-05…2026-11-14) · **0** archived-but-no-longer-listed. Full-library G6 pending storage. |
| G7 | `index rebuild` reproduces the **derived tables** identically (`recordings`, `recording_artifacts`, `sync_lag_samples`) | a + b | **(a) pass** (`ledger.test.ts`, demo step 7) · **(b) pass** (2026-12-11, owner, head `fa6ee32`) | right after an ordinary pull: 155 dirs → **155 indexed**, 0 corrupt, 0 orphaned; `index rebuild` reported the derived tables **identical** to the index they replaced |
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
  *2026-12-15 (owner, `doctor` on `01f77db`):* Plaud login ✓, refresh token
  **valid until 2026-12-21**. No `AuthError` recorded yet.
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
  *2026-12-11 (owner, ordinary pull, 99 listed):* 205 requests, 21 rate-limited, 0 failures.
  *2026-12-11 (owner, second ordinary pull):* 178 requests, 17 rate-limited, 0 failures.
  *2026-12-10 (owner, 11-15 → present, 151 recordings):* **1,001 requests, 105
  rate-limited (429)**, all absorbed by backoff (0 failures). Plaud's limit is
  tighter than the 250 ms spacing; keep measuring before changing it (§13).
- **G1 gap — Trash (2026-12-10, owner via Claude in Chrome):** Trash held
  **103** items while Recordings showed **1,018**; the listing showed **1,117**
  minutes later (Recordings + Trash = 1,121). The legacy `list_files` appears
  to include trashed recordings (no trash field in the listing). The owner is
  emptying Trash; the listing after that is the confirming check.
  **Result (2026-12-10): refuted.** After Trash was emptied the listing was
  unchanged at 1,117. The gap is exactly **99** both times (1,100 vs 1,001;
  1,117 vs 1,018) while both grew by 17, so it is a fixed set of recordings
  outside "My files → Recordings". Leading hypothesis: recordings uploaded
  by PlaudPort's v1 share/Gong import, filed elsewhere by Plaud 4.0. Owner to
  check what else My files holds. **Resolved:** the other 19 folders under
  My files hold the 99 (sum of all folders 1,118 vs 1,117 listed); see G1.
- **Folder badges are not exact (2026-12-11, owner via Claude in Chrome):** the
  Personal folder's badge said 34 while it held 35 items (a file directly in
  the folder was not counted). G1's residual 1 compared the listing with the
  sum of folder badges, so it may be a badge artefact; not proven, so G1
  stays provisional.
- **G5 criterion amended (2026-12-12, owner approval).** The plan's test was
  "recording appears with `created_at − start_at > 12 h`". On Plaud 4.0 data
  `created_at` equals `start_at` for recordings synced late (all 8 from the
  test day show 0.0 h), so it does not record when Plaud received a recording
  and that test could never pass. The criterion is now: a recording **absent**
  from an ordinary pull's listing, although the listing already held
  recordings that started after it, is **found by a later ordinary pull**
  inside the overlap window. That is the failure FR1a guards against.
- **`report --lag` implied overlap was unreliable (found 2026-12-12; fixed
  for issue #13).** It was computed from `created_at − start_at`, which reads
  0 for late syncs (above), so it could **understate** the window; the
  readout from before the fix ("2 days vs 14") must not be used. The fix
  records in each manifest which kind of run first discovered the recording
  and recommends 2 × the longest first-seen lag of **ordinary-pull**
  discoveries only, labelled an upper bound, with no number below 20 such
  samples. Recordings archived before the fix carry no provenance and are
  excluded, so the owner's archive shows "insufficient evidence" until 20
  new recordings have been found by ordinary pulls. The 14-day default stays.
- **FR3 live:** highlights (`mark_memo`) present on 6 of 151 recordings.

## Storage workflow pilot (iCloud Drive, D9) — pass across `79633e7` (2026-12-14) and `01f77db` (2026-12-15), owner

Evidence class **b** (owner's Mac, live account). It covers the storage workflow
only and does not stand in for the full-library G1c or G6. The steps (P1–P10)
are in [`ICLOUD-ARCHIVE.md`](ICLOUD-ARCHIVE.md#pilot-before-any-migration).

- **Result:** every step **passes**, run by the owner across two revisions:
  - **PR #15 head `79633e7` (2026-12-14):** P2 (the pilot pull), P3 (full
    8/8 checksum verification) and the initial P6 offload (Remove Download).
  - **Merged `main` `01f77db` (2026-12-15, UTC):** P1 after the claim upgrade;
    P4 cleanup and three `0`-count checks; P5 Finder check; P6 8/8 dataless
    check before P7; P7; P8; P9 retrieval and sha256 check of a **3 of 8**
    sample; and P10 fresh-ledger rebuild.
- **What it proves:** the iCloud **split-state storage workflow** — archive in
  iCloud Drive, ledger, lock and reports in local state — for one bounded day.
  It does **not** settle G1 (still **provisional**), and the **full-library G1c
  and G6 stay pending**: they wait for the full-library backfill. **O9**
  (whether customer audio may live in iCloud Drive) was open during the pilot;
  the owner answered it on 2026-12-22: acceptable.
- **History:** a first run on `79633e7` (2026-12-14) found two defects:
  - **P4:** 6 pre-guard legacy files in the archive's `.plaudport/`, written by a
    pull without `PLAUDPORT_STATE_DIR`;
  - **P7:** a writer id that included the host name, so the same Mac was refused
    as "another writer".

  Both were fixed in PR #15 (writers refuse the legacy layout on a
  maybe-synced archive; the writer id uses a machine id). On `01f77db` the
  6 files were removed and P4 verified clean, and the claim was upgraded once
  with `doctor --claim-archive`.
- **Archive:** a separate test archive at `~/Documents/PlaudPort Pilot`, with
  its state in `~/Library/Application Support/PlaudPort/pilot-state`
  (`PLAUDPORT_STATE_DIR`). The existing archive is untouched.
- **Prerequisites (met):**
  - Desktop & Documents in iCloud Drive is on;
  - D = **2026-12-11** (8 recordings);
  - the owner **explicitly confirmed that the 8 pilot recordings on D contained
    no customer recordings**, as `CLAUDE.md` requires while O9 is open (no
    recording details recorded here). O9 was open at the time
    (answered 2026-12-22);
  - PR #15 head `79633e7` for P2, P3 and the initial P6 offload (2026-12-14),
    and merged `main` at `01f77db` for every step from 2026-12-15.
- **Bounded:** every writing step is limited to D. Compare-only uses
  `--since D --until D`.
- **Automated (class a), done:** `src/stateDir.test.ts` covers
  - the legacy and split layouts;
  - no SQLite, lock, report or gate files in the archive;
  - lock contention with local state;
  - the writer claim across state dirs;
  - an index rebuild into a fresh local ledger;
  - discovery coverage and an unfinished listing range surviving loss of the
    local state;
  - offloaded audio, simulated with the `.icloud` placeholder, not being
    re-downloaded or reported missing.

| Step | Result |
|---|---|
| P1 preflight | **pass** (owner, 2026-12-15, `01f77db`). `doctor` after the claim upgrade: Node v26.10.0 ✓ · `better-sqlite3` native module ✓ · Plaud MCP `0.3.14` ✓ · Plaud login ✓ · Local state ✓ outside the archive · Archive writer ✓ (this Mac) · Archive lock ✓ free. First run on `79633e7` (2026-12-14) also passed: writer unclaimed, lock free |
| P2 pilot pull (D = 2026-12-11, `--since D --until D`) | **pass** (owner, 2026-12-14, `79633e7`): listed 8 (1 page), new 8, audio 8 ok / 0 failed, text +26 artifacts, 49 requests, 0 rate-limited. The same 8 recordings are re-checked on `01f77db` by P7, P8 and P10, and 3 of them by P9 |
| P3 checksums | **pass** (owner, 2026-12-14, `79633e7`): `report --verify-audio 100` 8/8 match; 3 of 8 re-downloaded and re-verified on `01f77db` by P9 |
| P4 no local state in the synced tree | **pass** (owner, 2026-12-15, `01f77db`). The 6 pre-guard legacy files found on `79633e7` (`lock`, `lock.sqlite`, `ledger.sqlite` + `-wal`, `-shm`, one run report) were removed; the `find` counts **0**, and `ls -A` of the archive's `.plaudport/` shows only `discovery.json` and `writer.json`. Rechecked after P8 and after P10: **0** both times |
| P5 Finder shows uploaded | **pass** (owner, 2026-12-15, `01f77db`): direct Finder observation of Documents → PlaudPort Pilot, at the top-level `2026/` folder and inside a recording folder (`audio.mp3`, `manifest.json`, `rev-0001/`…`rev-0003/`): every item shows iCloud's uploaded / cloud-download status, and **no item shows an uploading or waiting-to-upload status** |
| P6 Remove Download (dataless count) | **pass**. Initial offload (owner, 2026-12-14, `79633e7`): `ls -lO … \| grep -c dataless` = **8** of 8. Rechecked (owner, 2026-12-15, `01f77db`): still **8** of 8 dataless before P7 |
| P7 second pull, audio offloaded: no re-download, no duplicates | **pass** (owner, 2026-12-15, `01f77db`), after one `doctor --claim-archive` to upgrade the old-style claim: `pull --since D --until D` listed 8 (1 page), new 0, audio 0 ok / 0 failed, text +0 artifacts, 0 bundles resolved, 11 requests, 0 rate-limited. Dataless count **8 before, 8 after**: nothing re-downloaded |
| P8 compare-only: 0 missing in scope | **pass** (owner, 2026-12-15, `01f77db`): `pull --reconcile --compare-only --since D --until D`: 1,139 in Plaud, 8 in the archive · bounded to D: **8 in scope, 8 archived, 0 missing** · 1,131 outside it (not archived by choice) · **0** archived but no longer listed. Recording folders: **8** |
| P9 sample retrieved and re-verified | **pass** (owner, 2026-12-15, `01f77db`): `report --verify-audio 3` **3/3 match** — a sample of **3 of the 8**, downloaded on demand and matched to their sha256 (the full 8/8 verification is P3, on `79633e7`) |
| P10 rebuild into a fresh local ledger | **pass** (owner, 2026-12-15, `01f77db`): with `pilot-state` moved aside, `index rebuild` succeeded without `--claim-archive` (the writer id is kept at the same state path): 8 recording dirs → **8 indexed**, 0 corrupt, 0 orphaned. `report` reproduced all 8 recordings and every artifact count: `audio_ok` 8; `plaud_text_ok` 4, `plaud_text_pending` 4; transcript present 8; note present 8; outline present 6 / pending 2; polish present 4 / pending 4; highlights absent 4 / pending 4 |

## Main archive in iCloud Drive

O9 was answered on 2026-12-22 (owner: acceptable). A read-only check that day
found the main archive already copied to `~/Documents/PlaudPort Archive`, with
its writer claim and local ledger dated 2026-12-17:

- **166** recordings in both the old `data/archive` and the iCloud copy; all
  **1,326** recording files match by path and size;
- **166/166** audio files are offloaded (dataless); no ledger, lock, report or
  gate files are in the synced tree.

This compares names and sizes, not contents. **Pending (owner):** a checksum
run on the iCloud copy (`report --verify-audio 166`, which downloads the
audio), then the full-library backfill, G1c and G6. Keep `data/archive` until
the checksum run passes.

## Pending by design (class c)

Overlap window (14 d) and text timeout (7 d) calibration: measurement
installed (`report --lag`); decision at 30 days of samples or P6, whichever is
first. `report --lag` informs that decision from ordinary-pull discoveries
only (issue #13) and never changes the setting; the calibration itself is
still **pending** (owner, ongoing). Restore verification (FR14d) is P5.
