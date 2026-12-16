import { manifestPath, readManifest, type ImportRecord, type Logger } from "./archive.js";
import {
  assertTokenUsable,
  confirmAudio,
  createUpload,
  findImportsFolder,
  mergeParts,
  newFileId,
  planParts,
  refreshPartUrl,
  resolvePersonalWorkspace,
  uploadPart,
  UploadError,
  type UploadedPart,
} from "./uploadClient.js";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

/**
 * Uploading a local audio file into the owner's Plaud workspace, as a function.
 * Shared by the single-file CLI and the batch importer.
 */

export interface ImportOptions {
  audioPath: string;
  title: string;
  /** Epoch ms — the ORIGINAL recording time, not now. */
  startTime: number;
  /** An archive folder (share or local file): its manifest gates duplicates
   *  and records the result. */
  shareDir?: string;
  extraCopy?: boolean;
  log?: Logger;
}

export interface ImportResult {
  status: "imported" | "already-imported";
  fileId?: string;
  fileIdPrefixed?: string;
  bytes: number;
  /** Pre-v4 confirm_upload returned an MD5 to compare. v4 returns none, so this
   *  is now always undefined; kept so callers can still report it if it returns. */
  checksumMatched?: boolean;
  /** A copy was already in Plaud before this call. True for a skip, and for a
   *  deliberate re-import with extraCopy — so callers can say so either way. */
  wasAlreadyImported?: boolean;
  /** The id of that prior copy, when there was one. */
  previousFileIdPrefixed?: string;
}

const noop: Logger = () => {};

/**
 * The id as Plaud shows it elsewhere. Pre-v4 confirm_upload replied with a bare
 * id that other APIs prefix with `of_`; v4 ids already carry `f_` (2026-12).
 */
export function prefixedFileId(id: string | undefined): string | undefined {
  return id ? (/^o?f_/.test(id) ? id : `of_${id}`) : undefined;
}

/** Clear the pending-confirmation guard; only for outcomes known not to have created a recording. */
function clearPending(shareDir: string | undefined): void {
  if (!shareDir) return;
  const manifest = readManifest<ImportRecord>(shareDir);
  if (!manifest?.importConfirmationPending) return;
  delete manifest.importConfirmationPending;
  writeFileSync(manifestPath(shareDir), JSON.stringify(manifest, null, 2));
}

export async function importArchive(opts: ImportOptions): Promise<ImportResult> {
  const log = opts.log ?? noop;
  const bytes = statSync(opts.audioPath).size;

  const previous = opts.shareDir ? readManifest<ImportRecord>(opts.shareDir) : null;
  if (previous?.importConfirmationPending) {
    throw new UploadError("Plaud may already have this recording. Check Personal before importing again. Automatic retry is blocked to avoid a duplicate.",
      "See README troubleshooting for an uncertain upload confirmation.");
  }
  const previousFileIdPrefixed = previous?.importedFileId
    ? (previous.importedFileIdPrefixed ?? prefixedFileId(previous.importedFileId))
    : undefined;
  if (previous?.importedFileId && !opts.extraCopy) {
    return {
      status: "already-imported",
      fileId: previous.importedFileId,
      fileIdPrefixed: previousFileIdPrefixed,
      bytes,
      wasAlreadyImported: true,
      previousFileIdPrefixed,
    };
  }

  if (previous?.artifactErrors?.length) {
    throw new UploadError("The local backup of this share is incomplete, so it was not uploaded to Plaud.",
      `Fetch the share again to complete it. Missing: ${previous.artifactErrors.join("; ")}`);
  }

  assertTokenUsable();

  // Where the recording lands is decided here: the bearer's own Personal
  // workspace, confirmed by Plaud — never the browser's open tab (PRD O6).
  const scope = await resolvePersonalWorkspace();
  const title = opts.title || basename(opts.audioPath);
  const target = await createUpload(scope, { fileName: title, fileSize: bytes });
  const file = readFileSync(opts.audioPath);
  const ranges = planParts(file.length, target.partUrls.length, target.partSize);

  // The parts must cover every byte: too few URLs would otherwise "succeed"
  // with a truncated recording. Checked before anything is sent.
  if (ranges.length !== target.partUrls.length || (ranges.at(-1)?.end ?? 0) !== file.length) {
    throw new UploadError(
      `Plaud asked for ${target.partUrls.length} parts but this file splits into ${ranges.length}.`,
      "Plaud's part size has probably changed; PART_SIZE in src/uploadClient.ts needs updating.",
    );
  }

  const parts: UploadedPart[] = [];
  for (const [i, url] of target.partUrls.entries()) {
    const range = ranges[i]!;
    const body = file.subarray(range.start, range.end);
    log(`  Uploading part ${range.partNumber} of ${ranges.length}…`);
    try {
      parts.push(await uploadPart(url, range.partNumber, body));
    } catch (e) {
      // An expired presigned URL is refused by storage with 400/403; Plaud re-issues it.
      if (!(e instanceof UploadError) || (e.storageStatus !== 400 && e.storageStatus !== 403)) throw e;
      const fresh = await refreshPartUrl(scope, target.uploadId, range.partNumber);
      parts.push(await uploadPart(fresh, range.partNumber, body));
    }
  }

  await mergeParts(scope, target.uploadId, parts);
  // File it under Imports, as Plaud's own upload does (read-only lookup).
  const importsFolder = await findImportsFolder(scope);

  // Persist BEFORE the write that creates a Plaud recording. If the response
  // is lost (or saving its id fails), retrying must not create another copy.
  if (opts.shareDir) {
    const manifest = readManifest<ImportRecord>(opts.shareDir);
    if (!manifest) throw new UploadError("The backup manifest is missing. Restore it before importing.");
    manifest.importConfirmationPending = true;
    writeFileSync(manifestPath(opts.shareDir), JSON.stringify(manifest, null, 2));
  }
  let created;
  try {
    created = await confirmAudio(scope, {
      fileId: newFileId(),
      uploadId: target.uploadId,
      fileName: title,
      startTime: opts.startTime,
      keepBoth: Boolean(opts.extraCopy),
      targetNodeId: importsFolder,
    });
  } catch (e) {
    // Plaud explicitly refused (a body status, e.g. a name conflict): nothing
    // was created, so a retry is safe. Lost replies keep the guard.
    if (e instanceof UploadError && e.plaudStatus !== undefined) clearPending(opts.shareDir);
    throw e;
  }

  if (typeof created?.file_id !== "string" || !created.file_id.trim()) {
    throw new UploadError("Plaud did not return a recording ID. Check Personal before importing again; the recording may already exist.");
  }
  const createdId = created.file_id;

  if (opts.shareDir) {
    const manifest = readManifest<ImportRecord>(opts.shareDir);
    if (manifest) {
      delete manifest.importConfirmationPending;
      manifest.importedFileId = createdId;
      manifest.importedFileIdPrefixed = prefixedFileId(createdId);
      manifest.importedAt = new Date().toISOString();
      writeFileSync(manifestPath(opts.shareDir), JSON.stringify(manifest, null, 2));
    }
  }

  return {
    status: "imported",
    fileId: createdId,
    fileIdPrefixed: prefixedFileId(createdId),
    bytes,
    wasAlreadyImported: Boolean(previousFileIdPrefixed),
    previousFileIdPrefixed,
  };
}
