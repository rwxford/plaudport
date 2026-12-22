# Keeping the archive in iCloud Drive

Owner decision **D9** (PRD-PIPELINE, 2026-12-13): the archive lives in iCloud
Drive and macOS keeps it in sync. PlaudPort only reads and writes ordinary
files there and never talks to iCloud itself. Requirements: FR14a–c and NFR2;
the privacy trade-off is recorded in PRD §8 and policy question O9 (answered).

## Layout

| What | Where | Synced? |
|---|---|---|
| Recordings: `<YYYY>/<MM>/<id>/` with `audio.mp3`, `manifest.json`, immutable `rev-NNNN/` | `PLAUDPORT_ARCHIVE_ROOT` = `~/Documents/PlaudPort Archive` | yes |
| Discovery coverage and any unfinished listing range (`.plaudport/discovery.json`) | inside the archive | yes; it belongs to the archive and must survive a lost Mac |
| Writer claim (`.plaudport/writer.json`): which PlaudPort may write this archive | inside the archive | yes |
| SQLite ledger, writer lock, run reports, gate scratch (can hold a signed URL) | `PLAUDPORT_STATE_DIR` = `~/Library/Application Support/PlaudPort/state` | **no** |
| Plaud sign-in (`~/.plaud/`), `.env`, the pinned MCP package | where they already are | no |

`.env` for this setup (quotes are fine; `~/` is expanded):

```
PLAUDPORT_ARCHIVE_ROOT="~/Documents/PlaudPort Archive"
PLAUDPORT_STATE_DIR="~/Library/Application Support/PlaudPort/state"
```

Leave `PLAUDPORT_STATE_DIR` unset and nothing changes: the ledger and lock stay
in `<archive>/.plaudport/` (the legacy layout). Don't use that layout in a
synced folder, because a sync client copies a database in the middle of a
write and doesn't honour POSIX locks. Without `PLAUDPORT_STATE_DIR`, every
command refuses an archive that is in iCloud Drive, Documents or Desktop, or
that a split-layout writer has claimed. That covers writers (`pull`,
`index rebuild`, `gate`) and also read-only ones (`report`, `pull --dry-run`,
`pull --reconcile --compare-only`). The refusal comes before any SQLite file
is opened: even a read-only open of a WAL ledger recreates its `-wal` and
`-shm` files. `doctor` reports the setup as a failure and probes only the
local per-archive lock, never the lock inside the archive. The pilot's P4
found files that a run without the setting had left.

**Use only a PlaudPort version that has `PLAUDPORT_STATE_DIR`** against a
split-layout archive. An older checkout ignores the setting and writes its
ledger, lock and reports into the archive.

`~/Documents` is synced to iCloud only when **System Settings → Apple Account →
iCloud → iCloud Drive → Desktop & Documents Folders** is on. `doctor` can't
tell from the path whether it is on, so it treats Documents, Desktop and iCloud
Drive as "may be synced". A state dir in any of them is refused, by `doctor`
and by every command. The check uses **resolved** paths: a state dir that looks
local but is a symlink into Documents or into the archive is refused too, and
so is a directory inside the archive with an unusual name such as `..state`.
The files PlaudPort keeps **inside** the state dir are checked too:
`ledger.sqlite`, `lock.sqlite` (each with `-wal`, `-shm` and `-journal`),
`lock`, `archive.json` (and its temp file `archive.json.tmp`), `reports/`, `gate/`
and `gate/g3b.json`. In the archive, `.plaudport/writer.json`, `discovery.json`
and their `.tmp` names may not be symlinks either. Every atomic write creates its
temp file with `O_EXCL` and never follows a symlink, and it refuses a symlink at
the destination. None may be
a symlink, live or dangling, and each must resolve inside the state dir,
outside the archive and outside a synced folder. Every command checks them
before it opens or writes anything, `doctor` reports a failure, and run
reports and the lock file are created with `O_EXCL`, so a link planted
mid-run receives nothing.

**One state dir per archive.** The first writer records which archive the state
dir serves (`archive.json` in the state dir). Every command then refuses a
different archive instead of mixing two archives into one ledger. Give each
archive (for example the pilot) its own `PLAUDPORT_STATE_DIR`.

## One writer per archive

- On one Mac, every writer also takes a **per-archive lock**, keyed by the
  archive's real path and kept in an unsynced per-user folder
  (`~/Library/Application Support/PlaudPort/locks`). A second `pull`,
  `index rebuild` or `doctor --claim-archive` for the same archive waits,
  exit code 3 "archive busy", whatever state dir it uses. So a claim can't be
  moved while the current writer is running.
- Across Macs, iCloud has no locking. The first pull records a **writer
  claim** in the archive. That first claim is created atomically, so two
  first-time writers can't both win, and it never replaces an existing claim.
- After that, only the claimant writes. These are refused (exit 3) before they
  create anything:
  - a PlaudPort with a different state dir, for example on another Mac;
  - a command run **without** `PLAUDPORT_STATE_DIR` (the legacy layout);
  - any writer, when the claim file can't be read, for example after an
    iCloud conflict.
- A split-layout writer also waits while a legacy-layout writer holds the
  lock inside the archive.
- To move the archive to a new writer (a new Mac, or a renamed one), retire the
  old writer first, then run `plaudport doctor --claim-archive` on the new
  one.
- A writer is identified by a random **machine id**, created once in
  `~/Library/Application Support/PlaudPort/machine-id`, together with its
  state dir. It is not the host name, which macOS changes with the network.
  The host name in the claim is only a label for people.
- Wiping and recreating the state dir **at the same path on the same Mac**
  keeps the claim. `plaudport index rebuild` then rebuilds the ledger from the
  manifests (FR14c).
- The claim can't stop two Macs that both start writing before either claim
  has synced. The rule is still one writer; the claim catches mistakes, not a
  race.

## The gate's signed URL

`plaudport gate g3b start` keeps one signed audio URL until `finish`. It is
written only to `gate/` in the local state dir, never to the archive. Before
it fetches or writes the URL, the gate refuses:
- a run without `PLAUDPORT_STATE_DIR` on an archive that is claimed or may be
  synced (an old in-archive ledger would otherwise lead it to write there);
- a `gate/` folder or kept-URL file that resolves outside the local state dir,
  for example through a symlink.

## Offloaded audio ("Remove Download", "Optimize Mac Storage")

- **Pull:** never reads audio it has already archived. Audio that macOS has
  offloaded to iCloud is not downloaded again, not duplicated, and not reported
  missing. `pull --reconcile --compare-only` checks the manifests and text
  revisions, not the audio.
- **Commands that read audio** download it on demand, so they can be slow and
  use bandwidth: `report --verify-audio N`, and `gate g3b finish` (only its
  fresh download, which goes to a temporary folder).
- **Recent macOS:** an offloaded file keeps its name and becomes "dataless"
  (`ls -lO` shows `dataless`).
- **Older macOS:** an offloaded file is replaced by a `.audio.mp3.icloud`
  placeholder. A pull tolerates both.

## Space, backup and privacy

- **iCloud storage:** the whole library is about 45 GB at about 55 MB per
  recorded hour, so iCloud storage needs room for it plus growth.
- **Not a backup.** iCloud Drive copies deletions and damage to every device
  (BACKUP.md). Set `PLAUDPORT_BACKUP_HINT` only for a real, separate backup,
  and check that it really has the audio: a local backup can only copy what
  is downloaded on the Mac.
- **Apple holds the content:** archived audio and text are stored with Apple
  under the owner's account. Advanced Data Protection makes iCloud Drive
  end-to-end encrypted; turning it on is the owner's call.
- **Policy:** customer meetings may live there (O9, confirmed by the owner
  2026-12-22). Publishing transcripts elsewhere is a separate question (O6).

## Pilot (before any migration)

The pilot proves the storage workflow on a separate, small test archive. The
existing archive at `data/archive` stays where it is. Migrating it is a
**separate decision after the pilot passes** (and after O9, answered
2026-12-22).

Pilot paths, set in the shell so `.env` is untouched (shell values override
`.env`):

```
cd <your PlaudPort checkout>
git fetch origin && git switch <this PR's branch>
export PLAUDPORT_ARCHIVE_ROOT="$HOME/Documents/PlaudPort Pilot"
export PLAUDPORT_STATE_DIR="$HOME/Library/Application Support/PlaudPort/pilot-state"
```

**Hold:** the live pilot is on hold until the PR's review approves the exact
head.

`D` is a small owner-approved date range: one day with a few recordings
(proposed: **2026-12-11**). **Prerequisite at the time (O9 was open):** the owner
confirms that every recording on D may be stored in iCloud Drive (for example,
no customer meetings), or uses a day holding only synthetic or test
recordings. Every command below that writes is bounded to D, so nothing from
another day is uploaded.

| # | Step | Command / action | Pass when |
|---|---|---|---|
| P1 | Preflight | `npm run doctor` | Local state ✓ (outside the archive), Archive writer ✓ unclaimed |
| P2 | Pilot pull | `npm run pull -- --since D --until D` | exit 0; audio *n* ok / 0 failed |
| P3 | Checksums | `npm run report -- --verify-audio 100` | *n*/*n* match |
| P4 | Nothing local in the synced tree | `find "$PLAUDPORT_ARCHIVE_ROOT" \( -name '*.sqlite*' -o -name lock -o -path '*/reports/*' -o -path '*/gate/*' \) \| wc -l` | `0` |
| P5 | Uploaded | Finder → Documents → PlaudPort Pilot | no "uploading" status on any file |
| P6 | Offload | Finder: select the pilot `audio.mp3` files → right-click → **Remove Download**; then `ls -lO "$PLAUDPORT_ARCHIVE_ROOT"/*/*/*/audio.mp3 \| grep -c dataless` | count = *n* |
| P7 | Second pull with audio offloaded (bounded to D) | `npm run pull -- --since D --until D` | new 0; audio 0 ok / 0 failed (nothing re-downloaded); `ls -lO … \| grep -c dataless` still *n* |
| P8 | Membership for exactly D | `npm run pull -- --reconcile --compare-only --since D --until D` (writes nothing) | *n* in Plaud in scope, *n* archived, 0 missing in scope; no duplicate folders (`ls "$PLAUDPORT_ARCHIVE_ROOT"/*/* \| wc -l` unchanged) |
| P9 | Retrieve a sample and re-verify | `npm run report -- --verify-audio 3` | 3/3 match (those files download again) |
| P10 | Rebuild into a fresh local ledger | `mv "$PLAUDPORT_STATE_DIR" "$PLAUDPORT_STATE_DIR.bak"`, then `npm run index -- rebuild`, then `npm run report` | rebuilt *n* indexed, 0 corrupt; report counts as before |

Record the counts (no ids or titles) in `docs/P0-GATE.md` under "Storage
workflow pilot". Any step not run stays **pending**. The pilot is evidence for
the storage workflow only: full-library G1c and G6 still need their own runs.
