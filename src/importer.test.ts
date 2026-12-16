import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// All requests are intercepted; no real credentials or Plaud endpoints are used.
const PERSONAL = "ws_fictionalPersonal";
/** A fictional unsigned workspace token; only exp/wid/wtype matter here. */
const bearer = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString("base64url")}.signature`;
process.env.PLAUD_AUTH = bearer({ wid: PERSONAL, wtype: "0" });
process.env.PLAUD_DEVICE_ID = "fictional-device";
delete process.env.PLAUD_USER_TOKEN;
delete process.env.PLAUD_COOKIE;


interface Fixture {
  confirms: number;
  creates: number;
  refreshes: number;
  scopes: Set<string | null>;
  confirmBody?: Record<string, unknown>;
  puts?: number;
  mergeBody?: { parts?: unknown[] };
}

/** A stand-in for Plaud v4. `onConfirm` decides the confirm-audio-web reply. */
function fakePlaud(dir: string, onConfirm: () => Response | Promise<Response>, opts: { expireFirstPart?: boolean; partUrls?: number; noImportsFolder?: boolean } = {}) {
  const f: Fixture = { confirms: 0, creates: 0, refreshes: 0, scopes: new Set() };
  let expired = opts.expireFirstPart ?? false;
  const fetchImpl = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.endsWith("/user-app/profile/workspace/me")) {
      assert.ok(headers.get("authorization")?.startsWith("Bearer "));
      assert.equal(headers.get("x-pld-user"), null, "x-pld-user is no longer sent");
      return Response.json({ status: 0, data: { basic: { workspace_id: headers.get("x-scope-id") } } });
    }
    if (url.includes("/file-app/v4/folders/children")) {
      assert.equal(headers.get("x-scope-id"), PERSONAL);
      if (opts.noImportsFolder) return Response.json({ status: 0, data: { items: [{ node_id: "n_rec", type: 1, system_folder_type: 1 }] } });
      const page2 = url.includes("cursor=");
      return Response.json({ status: 0, data: page2
        ? { items: [{ node_id: "n_fictionalImports", type: 1, system_folder_type: 2 }] }
        : { items: [{ node_id: "n_rec", type: 1, system_folder_type: 1 }, { node_id: "n_file", type: 2, system_folder_type: 2 }], next_cursor: "page2" } });
    }
    if (url.includes("/file-app/v4/upload/")) f.scopes.add(headers.get("x-scope-id"));
    if (url.endsWith("/file-app/v4/upload/create")) {
      f.creates++;
      assert.equal(headers.get("x-scope-type"), "workspace");
      assert.equal(body.file_name, "Fictional meeting", "sent without its extension");
      const n = opts.partUrls ?? 1;
      return Response.json({ status: 0, data: { upload_id: "fictional-upload",
        part_urls: Array.from({ length: n }, (_, i) => `https://api.plaud.ai/fictional-storage/${i + 1}`), total_chunks: n } });
    }
    if (url.includes("fictional-storage")) {
      f.puts = (f.puts ?? 0) + 1;
      if (expired && url.endsWith("/1")) { expired = false; return new Response("Request has expired", { status: 403 }); }
      return new Response(null, { headers: { etag: '"fictional-etag"' } });
    }
    if (url.endsWith("/file-app/v4/upload/refresh-url")) {
      f.refreshes++;
      return Response.json({ status: 0, data: { part_url: "https://api.plaud.ai/fictional-storage/1?fresh" } });
    }
    if (url.endsWith("/file-app/v4/upload/merge-part")) { f.mergeBody = body; return Response.json({ status: 0, data: {} }); }
    if (url.endsWith("/file-app/v4/upload/confirm-audio-web")) {
      f.confirms++;
      f.confirmBody = body;
      assert.equal(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).importConfirmationPending, true);
      return onConfirm();
    }
    throw Error("Unexpected request in fixture");
  };
  return { f, fetchImpl: fetchImpl as typeof fetch };
}

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), "plaudport-confirm-"));
  writeFileSync(join(dir, "audio.mp3"), "fictional audio bytes");
  writeFileSync(join(dir, "manifest.json"), "{}");
  return { dir, opts: { audioPath: join(dir, "audio.mp3"), title: "Fictional meeting.mp3", startTime: 1_700_000_000_000, shareDir: dir } };
}

test("confirmation requires a recording ID and uncertain results block duplicate retries", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  let reply: unknown = {};
  let disconnect = false;
  const { f, fetchImpl } = fakePlaud(dir, () => {
    if (disconnect) throw new TypeError("fictional lost response");
    return Response.json({ status: 0, data: reply });
  });
  globalThis.fetch = fetchImpl;
  try {
    await assert.rejects(importArchive(opts), /did not return a recording ID/);
    await assert.rejects(importArchive(opts), /Automatic retry is blocked/);
    await assert.rejects(importArchive({ ...opts, extraCopy: true }), /Automatic retry is blocked/);
    assert.equal(f.confirms, 1);

    writeFileSync(join(dir, "manifest.json"), "{}");
    disconnect = true;
    await assert.rejects(importArchive(opts), /Could not reach/);
    await assert.rejects(importArchive(opts), /Automatic retry is blocked/);
    assert.equal(f.confirms, 2);

    writeFileSync(join(dir, "manifest.json"), "{}");
    disconnect = false;
    reply = { file_id: "f_fictionalrecording", node_id: "n_fictional" };
    const result = await importArchive(opts);
    assert.equal(result.status, "imported");
    assert.equal(result.fileIdPrefixed, "f_fictionalrecording", "v4 ids are not given an of_ prefix");
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    assert.equal(manifest.importedFileId, "f_fictionalrecording");
    assert.equal(manifest.importConfirmationPending, undefined);
    assert.equal((await importArchive(opts)).status, "already-imported");
    assert.equal(f.confirms, 3);

    // Every upload call was scoped to the Personal workspace, never the team one.
    assert.deepEqual([...f.scopes], [PERSONAL]);
    assert.deepEqual(f.mergeBody?.parts, [{ etag: "fictional-etag", part_number: 1 }]);
    assert.equal(f.confirmBody?.start_time, 1_700_000_000_000, "dated with the ORIGINAL recording time");
    assert.equal(f.confirmBody?.file_name, "Fictional meeting");
    assert.equal(f.confirmBody?.scene_source, 101);
    assert.equal(f.confirmBody?.target_node_id, "n_fictionalImports", "filed under Imports (found on page 2, folders only)");
    assert.match(String(f.confirmBody?.file_id), /^f_[0-9a-f]{32}$/);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit refusal at confirm (name conflict) clears the guard so a retry is allowed", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  let conflict = true;
  const { f, fetchImpl } = fakePlaud(dir, () =>
    conflict
      ? Response.json({ status: -1800413, msg: "file name conflict" })
      : Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }));
  globalThis.fetch = fetchImpl;
  try {
    await assert.rejects(importArchive(opts), (e: Error & { hint?: string }) => /-1800413/.test(e.message) && /already has a recording with this title/.test(e.hint ?? ""));
    assert.equal(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).importConfirmationPending, undefined);
    conflict = false;
    assert.equal((await importArchive(opts)).status, "imported");
    assert.equal(f.confirms, 2);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired part URL is re-issued once and the upload continues", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  const { f, fetchImpl } = fakePlaud(dir, () => Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }), { expireFirstPart: true });
  globalThis.fetch = fetchImpl;
  try {
    assert.equal((await importArchive(opts)).status, "imported");
    assert.equal(f.refreshes, 1);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the upload scope is the bearer's own Personal workspace, or nothing is uploaded (Codex #1)", async () => {
  const { personalScopeFromBearer } = await import("./uploadClient.js");
  assert.equal(personalScopeFromBearer(`Bearer ${bearer({ wid: PERSONAL, wtype: "0" })}`), PERSONAL);
  assert.equal(personalScopeFromBearer(bearer({ wid: PERSONAL, wtype: 0 })), PERSONAL, "numeric type accepted");
  assert.throws(() => personalScopeFromBearer(bearer({ wid: "ws_fictionalTeam", wtype: "1" })), /team workspace/);
  for (const wid of ["", "   ", undefined, "not-a-workspace", 42]) {
    assert.throws(() => personalScopeFromBearer(bearer({ wid, wtype: "0" })), /does not name a workspace/);
  }
  assert.throws(() => personalScopeFromBearer("not-a-jwt"), /does not name a workspace/);
});

test("Plaud must confirm the bearer's workspace before any upload", async () => {
  const { resolvePersonalWorkspace } = await import("./uploadClient.js");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ status: 0, data: { basic: { workspace_id: "ws_somethingElse" } } })) as typeof fetch;
  try {
    await assert.rejects(resolvePersonalWorkspace(), /did not confirm/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("too few part URLs are refused before any bytes are sent (Codex #2)", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  writeFileSync(opts.audioPath, Buffer.alloc(6 * 1024 * 1024, 1)); // needs two 5 MiB parts
  const originalFetch = globalThis.fetch;
  const { f, fetchImpl } = fakePlaud(dir, () => Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }), { partUrls: 1 });
  globalThis.fetch = fetchImpl;
  try {
    await assert.rejects(importArchive(opts), /splits into|parts/);
    assert.equal(f.puts ?? 0, 0, "nothing uploaded");
    assert.equal(f.confirms, 0);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit extra copy asks Plaud to keep both on a title clash; the default does not (Codex #3)", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  const { f, fetchImpl } = fakePlaud(dir, () => Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }));
  globalThis.fetch = fetchImpl;
  try {
    await importArchive(opts);
    assert.equal(f.confirmBody?.conflict_strategy, undefined);
    await importArchive({ ...opts, extraCopy: true });
    assert.equal(f.confirmBody?.conflict_strategy, "keep_both");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new file ids are f_ + a UUIDv7 in hex, time-ordered like the web app's", async () => {
  const { newFileId } = await import("./uploadClient.js");
  const now = Date.parse("2026-12-15T12:00:00Z");
  const id = newFileId(now, Buffer.alloc(10, 0xff));
  assert.match(id, /^f_[0-9a-f]{32}$/);
  assert.equal(parseInt(id.slice(2, 14), 16), now, "first 48 bits are the time in ms");
  assert.equal(id[14], "7", "version nibble");
  assert.match(id[18]!, /[89ab]/, "RFC 4122 variant");
  assert.ok(newFileId(now) < newFileId(now + 1), "ids sort by time");
});

test("without an Imports folder the target is left to Plaud, not forced to root", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  const { f, fetchImpl } = fakePlaud(dir, () => Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }), { noImportsFolder: true });
  globalThis.fetch = fetchImpl;
  try {
    await importArchive(opts);
    assert.ok(f.confirmBody && !("target_node_id" in f.confirmBody));
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Codex review of 19b1e55, finding 4: the upload stays gated on a complete backup.
test("an incomplete share backup is not uploaded", async () => {
  const { importArchive } = await import("./importer.js");
  const { dir, opts } = workdir();
  const originalFetch = globalThis.fetch;
  const { f, fetchImpl } = fakePlaud(dir, () => Response.json({ status: 0, data: { file_id: "f_fictionalrecording" } }));
  globalThis.fetch = fetchImpl;
  try {
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ artifactErrors: ["HTTP 403 downloading the share's summary."] }));
    await assert.rejects(importArchive(opts), /backup of this share is incomplete/);
    assert.equal(f.creates, 0, "nothing was sent to Plaud");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
