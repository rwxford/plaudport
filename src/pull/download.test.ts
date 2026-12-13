import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { DownloadError, downloadToPart } from "./download.js";

// Private review of 95fcf41, finding 3 [P2]: a write-stream error while waiting
// for `drain` must become a DownloadError, never an unhandled rejection.

test("a disk-full error during the download is a DownloadError, not an unhandled rejection", { skip: !existsSync("/dev/full") }, async () => {
  const body = Buffer.alloc(8 * 1024 * 1024, 7); // big enough to hit backpressure
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-length": body.length });
    res.end(body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    await assert.rejects(
      () => downloadToPart(`http://127.0.0.1:${port}/a.mp3`, "/dev/full", { isAllowedHost: () => true, idleTimeoutMs: 5000 }),
      (e: unknown) => e instanceof DownloadError && e.errorClass === "disk_write",
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled, [], "no unhandled rejection escaped");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    srv.close();
  }
});
