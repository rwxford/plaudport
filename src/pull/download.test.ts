import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { tempRoot } from "../testing/fixtures.js";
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

async function serve(onRequest: () => void = () => {}) {
  const srv = createServer((_req, res) => {
    onRequest();
    res.end("synthetic audio");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/a.mp3`, close: () => srv.close() };
}
const OPTS = { isAllowedHost: () => true, idleTimeoutMs: 5000 };
const isPartSymlink = (e: unknown) => e instanceof DownloadError && e.errorClass === "part_symlink";

test("FR14b: audio is never written through a symlink at .part — live, dangling, or planted mid-request", async () => {
  const dir = tempRoot("part");
  const outside = join(tempRoot("outside"), "victim");
  writeFileSync(outside, "KEEP");
  const missing = join(tempRoot("outside"), "missing");
  const part = (n: string) => join(dir, n);
  symlinkSync(outside, part("live"));
  symlinkSync(missing, part("dangling"));
  let plant = false;
  let requests = 0;
  const srv = await serve(() => {
    requests++;
    if (plant) symlinkSync(outside, part("planted"));
  });
  try {
    await assert.rejects(() => downloadToPart(srv.url, part("live"), OPTS), isPartSymlink);
    await assert.rejects(() => downloadToPart(srv.url, part("dangling"), OPTS), isPartSymlink);
    assert.equal(requests, 0, "nothing was requested for a link");
    plant = true;
    await assert.rejects(() => downloadToPart(srv.url, part("planted"), OPTS), isPartSymlink);
    assert.equal(requests, 1);
    assert.equal(readFileSync(outside, "utf8"), "KEEP");
    assert.equal(existsSync(missing), false, "a dangling link's target is not created");
    assert.ok(lstatSync(part("live")).isSymbolicLink(), "the link is left for the owner to see");
  } finally {
    srv.close();
  }
});

test("a leftover regular .part restarts from zero, without touching another name of the same file", async () => {
  const dir = tempRoot("part");
  const other = join(dir, "other");
  writeFileSync(other, "a much longer leftover from an interrupted download");
  linkSync(other, join(dir, "audio.mp3.part"));
  const srv = await serve();
  try {
    const r = await downloadToPart(srv.url, join(dir, "audio.mp3.part"), OPTS);
    assert.equal(r.bytes, 15);
    assert.equal(readFileSync(join(dir, "audio.mp3.part"), "utf8"), "synthetic audio");
    assert.match(readFileSync(other, "utf8"), /^a much longer leftover/);
  } finally {
    srv.close();
  }
});
