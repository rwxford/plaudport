import { createHash } from "node:crypto";
import { constants, createWriteStream, lstatSync, openSync, unlinkSync } from "node:fs";

/**
 * Download a presigned audio URL to `<dir>/audio.mp3.part` (P0-PLAN §4):
 * restart from zero, never through a symlink, verify length against
 * Content-Length, sha256 on the fly.
 * The URL is a bearer credential: it is never logged or persisted, and errors
 * carry only a status/class.
 */

export class DownloadError extends Error {
  constructor(
    readonly errorClass: string,
    readonly status: number | null = null,
    /** Hostname only (never the URL), for the allowlist hint. */
    readonly host: string | null = null,
  ) {
    super(`audio download failed (${errorClass})`);
  }
}

export interface DownloadOptions {
  isAllowedHost: (host: string) => boolean;
  /** Abort if no bytes arrive for this long (headers or body). */
  idleTimeoutMs: number;
}

export async function downloadToPart(url: string, partPath: string, opts: DownloadOptions): Promise<{ bytes: number; sha256: string }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DownloadError("bad_url");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"))) {
    throw new DownloadError("insecure_url");
  }
  if (!opts.isAllowedHost(u.host)) throw new DownloadError("host_not_allowed", null, u.hostname);

  // Refused before the request, so nothing is fetched for a link.
  if (lstatSync(partPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new DownloadError("part_symlink");

  const ac = new AbortController();
  let timer = setTimeout(() => ac.abort(), opts.idleTimeoutMs);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(), opts.idleTimeoutMs);
  };
  try {
    let res: Response;
    try {
      res = await fetch(u, { signal: ac.signal, redirect: "error" });
    } catch {
      throw new DownloadError(ac.signal.aborted ? "timeout" : "network");
    }
    if (res.status === 403) throw new DownloadError("http_403", 403);
    if (!res.ok || !res.body) throw new DownloadError(`http_${res.status}`, res.status);
    const expected = Number(res.headers.get("content-length") ?? NaN);

    const hash = createHash("sha256");
    let bytes = 0;
    const out = createWriteStream(partPath, { fd: openPart(partPath) });
    // A write error (disk full, permissions) can arrive while we wait for
    // `drain`, which then never fires. Capture it once and make every wait
    // observe it, so it becomes a DownloadError instead of a hang or an
    // unhandled rejection (private review of 95fcf41, finding 3).
    let writeError: Error | null = null;
    const failed = new Promise<never>((_, reject) => out.once("error", (e) => reject((writeError = e))));
    failed.catch(() => {}); // observed below; never unhandled
    const done = new Promise<void>((resolve) => out.once("finish", () => resolve()));
    const settle = <T>(p: Promise<T>) => Promise.race([p, failed]);
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (writeError) break;
        bump();
        hash.update(chunk);
        bytes += chunk.length;
        if (!out.write(chunk)) await settle(new Promise<void>((r) => out.once("drain", () => r())));
      }
      if (writeError) throw writeError;
      out.end();
      await settle(done);
    } catch (e) {
      out.destroy();
      if (writeError) throw new DownloadError("disk_write");
      if (e instanceof DownloadError) throw e;
      throw new DownloadError(ac.signal.aborted ? "timeout" : "stream");
    }
    if (Number.isFinite(expected) && expected !== bytes) throw new DownloadError("length_mismatch");
    if (bytes === 0) throw new DownloadError("empty");
    return { bytes, sha256: hash.digest("hex") };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Open the .part file from zero without ever writing through a link: a leftover
 * regular file is removed (its inode may have another name), and O_NOFOLLOW
 * refuses a symlink planted since the check above.
 */
function openPart(path: string): number {
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
    return openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    throw new DownloadError((e as NodeJS.ErrnoException).code === "ELOOP" ? "part_symlink" : "disk_write");
  }
}
