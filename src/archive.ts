import { config } from "./config.js";
import { DownloadError, downloadToFile } from "./download.js";
import { detailToMarkdown, slugify, transcriptToText } from "./format.js";
import { fetchShareAudioUrl, fetchShareDetail, ShareApiError, type ShareDetail } from "./shareClient.js";
import type { ShareRef } from "./shareUrl.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Archiving a shared recording, as a function rather than a script — so one
 * link, a batch of links, and (later) a local web page can all use the same
 * code path instead of drifting apart.
 */

/** What the importer records once a recording is in Plaud — shared by share
 *  archives and local-file imports, so both dedupe the same way. */
export interface ImportRecord {
  /** Confirmation may have reached Plaud; retries must not create a duplicate. */
  importConfirmationPending?: boolean;
  importedFileId?: string;
  /** The same id with the `of_` prefix Plaud's own APIs and MCP use. */
  importedFileIdPrefixed?: string;
  importedAt?: string;
  /**
   * Text artifacts the share listed but that could not be downloaded on the
   * last fetch. Non-empty means the local backup is incomplete, and the
   * importer refuses to upload until a re-fetch completes it.
   */
  artifactErrors?: string[];
}

export interface ShareManifest extends ImportRecord {
  shareId: string;
  fetchedAt: string;
  title: string;
  recordedAt: string | null;
  durationMs: number | null;
  language: string | null;
  audio: { file: string; bytes: number; sha256: string; contentType: string | null } | null;
  counts: { utterances: number; polishedUtterances: number; outlineTopics: number; notes: number };
  files: string[];
}

export interface ArchiveResult {
  dir: string;
  manifest: ShareManifest;
  /** Set when the audio could not be fetched; the text side is still archived. */
  audioError?: string;
  /** Text artifacts that failed to download; whatever was available is still archived. */
  artifactErrors?: string[];
  audioReused: boolean;
}

export type Logger = (line: string) => void;
const noop: Logger = () => {};

export function manifestPath(dir: string): string {
  return join(dir, "manifest.json");
}

export function readManifest<T extends ImportRecord = ShareManifest>(dir: string): T | null {
  const path = manifestPath(dir);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * For each text artifact that failed to download this time, carry over the copy
 * in the previous `detail.json`, if there is one. Mutates `detail` and returns
 * the errors still unresolved (artifacts with no earlier copy).
 */
function keepPreviousArtifacts(detail: ShareDetail, dir: string, log: Logger): string[] {
  const failed = detail.artifact_failed ?? [];
  const errors = detail.artifact_errors ?? [];
  if (!failed.length) return [...errors];
  let before: ShareDetail["data_file"];
  try {
    before = (JSON.parse(readFileSync(join(dir, "detail.json"), "utf8")) as ShareDetail).data_file;
  } catch {
    before = undefined; // no earlier fetch, or unreadable: nothing to keep
  }
  const unresolved: string[] = [];
  const stillFailed: typeof failed = [];
  failed.forEach((field, i) => {
    const old = before?.[field];
    if (Array.isArray(old) && old.length) {
      (detail.data_file ??= {})[field] = old as never;
      log(`  ${errors[i] ?? `The ${field} could not be refreshed.`} Kept the copy saved earlier.`);
    } else {
      stillFailed.push(field);
      if (errors[i]) unresolved.push(errors[i]);
    }
  });
  if (stillFailed.length) {
    detail.artifact_failed = stillFailed;
    detail.artifact_errors = unresolved;
  } else {
    delete detail.artifact_failed;
    delete detail.artifact_errors;
  }
  return unresolved;
}

function writeIfPresent(dir: string, name: string, content: string, files: string[]) {
  if (!content.trim()) return;
  writeFileSync(join(dir, name), content);
  files.push(name);
}

/**
 * Fetch a share's metadata, transcripts and audio into `data/shares/<id>-<slug>/`.
 * Re-running verifies existing audio by checksum and skips the download.
 * A failed audio download is reported, not thrown: the transcript is still worth
 * keeping, and a share may legitimately have no audio.
 */
export async function archiveShare(ref: ShareRef, opts: { force?: boolean; log?: Logger } = {}): Promise<ArchiveResult> {
  const log = opts.log ?? noop;

  const detail: ShareDetail = await fetchShareDetail(ref);
  const title = detail.data_file?.filename?.trim() || "Untitled recording";

  const shares = join(config.dataDir, "shares");
  mkdirSync(shares, { recursive: true });
  // A renamed share must retain its import ledger. Do not follow directory
  // symlinks while looking for a previous archive.
  const existing = readdirSync(shares, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(`${ref.shareId}-`))
    .find(entry => readManifest(join(shares, entry.name))?.shareId === ref.shareId);
  const dir = join(shares, existing?.name ?? `${ref.shareId}-${slugify(title)}`);
  mkdirSync(dir, { recursive: true });

  // An artifact whose refresh failed keeps the last good copy from a previous
  // fetch, rather than being overwritten with nothing. Only artifacts with no
  // earlier copy count as missing.
  const artifactErrors = keepPreviousArtifacts(detail, dir, log);
  const f = detail.data_file ?? {};
  const counts = {
    utterances: f.trans_result?.length ?? 0,
    polishedUtterances: f.transaction_polish?.length ?? 0,
    outlineTopics: f.outline_result?.length ?? 0,
    notes: f.notes_list?.length ?? 0,
  };

  const files: string[] = [];
  writeFileSync(join(dir, "detail.json"), JSON.stringify(detail, null, 2));
  files.push("detail.json");
  writeIfPresent(dir, "transcript.txt", transcriptToText(f.trans_result), files);
  writeIfPresent(dir, "transcript-polished.txt", transcriptToText(f.transaction_polish), files);
  writeIfPresent(dir, "recording.md", detailToMarkdown(detail, ref.shareId), files);

  const audioPath = join(dir, "audio.mp3");
  const previous = readManifest(dir);
  let audio: ShareManifest["audio"] = null;
  let audioReused = false;
  let audioError: string | undefined;

  if (!opts.force && previous?.audio && existsSync(audioPath)) {
    const onDisk = createHash("sha256").update(readFileSync(audioPath)).digest("hex");
    if (onDisk === previous.audio.sha256) {
      audio = previous.audio;
      audioReused = true;
      log("  Audio already archived and verified — skipping download.");
    }
  }

  if (!audio && detail.is_audio) {
    try {
      log("  Requesting audio link…");
      const tempUrl = await fetchShareAudioUrl(ref);
      let lastPct = -1;
      const result = await downloadToFile(tempUrl, audioPath, {
        expectMediaType: true,
        onProgress: (bytes, total) => {
          const pct = total ? Math.floor((bytes / total) * 100) : -1;
          if (pct >= 0 && pct !== lastPct && pct % 25 === 0) {
            lastPct = pct;
            log(`  Downloading… ${pct}%`);
          }
        },
      });
      audio = { file: "audio.mp3", ...result };
      files.push("audio.mp3");
    } catch (e) {
      if (e instanceof DownloadError || e instanceof ShareApiError) {
        audioError = e.hint ? `${e.message} — ${e.hint}` : e.message;
      } else {
        throw e;
      }
    }
  }

  const manifest: ShareManifest = {
    // Keep any import record from a previous run: re-fetching must not make the
    // archive forget that this recording is already in Plaud.
    ...(previous ?? {}),
    shareId: ref.shareId,
    fetchedAt: new Date().toISOString(),
    title,
    recordedAt: f.start_time ? new Date(f.start_time).toISOString() : null,
    durationMs: f.duration ?? null,
    language: f.file_language ?? null,
    audio,
    counts,
    files,
    // Always replaced, never inherited: a clean re-fetch clears the old errors.
    artifactErrors: artifactErrors.length ? artifactErrors : undefined,
  };
  writeFileSync(manifestPath(dir), JSON.stringify(manifest, null, 2));

  return { dir, manifest, audioError, artifactErrors: manifest.artifactErrors, audioReused };
}
