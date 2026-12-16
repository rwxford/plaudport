import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";

// A stand-in for Plaud's share API, started before shareClient is imported so
// config picks up its address. It records every request path/headers, answers a
// success body for a normal link and a Plaud-style error body for the ":error"
// token, so one server covers both the happy path and the failure path.
let server: Server;
let port = 0;
// Invented content for a v4-format share (2026-12): one access call lists
// artifacts, each fetched from its own presigned URL.
const V4_TRANSCRIPT = [{ start_time: 0, end_time: 900, content: "Fictional line.", speaker: "Speaker 1" }];
const V4_POLISHED = [{ start_time: 0, end_time: 900, content: "Fictional polished line.", speaker: "Speaker 1", original_speaker: "Speaker 1" }];
const V4_OUTLINE = [{ start_time: 0, end_time: 900, topic: "Fictional topic" }];
const V4_SUMMARY = "## Fictional summary\n\n- one point\n";
const v4Body = (withAudio = true) => ({
  status: 0,
  msg: "success",
  data: {
    node: { node_id: "n_fictional", name: "Fictional v4 meeting", created_at_show_ms: 1_700_000_000_000 },
    meta: { file_id: "f_fictional", file_type: "REC", duration: 900_000, task_status: 1, start_time: 1_700_000_000_000 },
    objects: [
      ...(withAudio ? [{ object_type: "AUDIO_TRANSCODED", mime_type: "audio/mpeg", content_url: `http://127.0.0.1:${port}/store/audio.mp3?X-Amz-Signature=fictional` }] : []),
      { object_type: "TRANSCRIPT", language: "en", content_url: `http://127.0.0.1:${port}/store/transcript.json.gz` },
      { object_type: "POLISHED_TRANSCRIPT", language: "en", content_url: `http://127.0.0.1:${port}/store/polished_transcript.json.gz` },
      { object_type: "SUMMARY", language: "en", content_url: `http://127.0.0.1:${port}/store/summary.md` },
      { object_type: "OUTLINE", language: "en", content_url: `http://127.0.0.1:${port}/store/outline.json` },
    ],
  },
});
let mod: typeof import("./shareClient.js");
const seen: { url: string; headers: IncomingHttpHeaders }[] = [];

before(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    const url = req.url ?? "";
    if (url.startsWith("/store/")) {
      // Stored gzipped and served WITHOUT content-encoding, like the .json.gz objects.
      if (url.startsWith("/store/transcript.json.gz")) return void res.end(gzipSync(JSON.stringify(V4_TRANSCRIPT)));
      if (url.startsWith("/store/polished_transcript.json.gz")) return void res.end(gzipSync(JSON.stringify(V4_POLISHED)));
      if (url.startsWith("/store/outline.json")) return void res.end(JSON.stringify(V4_OUTLINE));
      if (url.startsWith("/store/summary.md")) return void res.end(V4_SUMMARY);
      if (url.startsWith("/store/broken")) {
        // Headers, part of the body, then the connection drops.
        res.writeHead(200, { "content-length": "1000" });
        res.write("## Half a summ");
        return void setTimeout(() => res.destroy(), 20);
      }
      if (url.startsWith("/store/forbidden")) { res.writeHead(403); return void res.end("Request has expired"); }
      // A redirect, even to an allowlisted host, is refused: fetch would follow
      // it without the allowlist seeing the destination.
      if (url.startsWith("/store/redirect")) { res.writeHead(302, { location: "/store/outline.json" }); return void res.end(); }
      if (url.startsWith("/store/huge")) {
        // Chunked, no content-length: the cap must hold while reading.
        const mb = Buffer.alloc(1024 * 1024, 0x20);
        let sent = 0;
        const pump = () => {
          while (sent < 60) {
            sent++;
            if (!res.write(mb)) return void res.once("drain", pump);
          }
          res.end();
        };
        res.on("error", () => {});
        return void pump();
      }
      res.writeHead(404);
      return void res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (url.includes("::v4token")) return void res.end(JSON.stringify(v4Body()));
    if (url.includes("::v4noaudio")) return void res.end(JSON.stringify(v4Body(false)));
    const swap = (index: number, path: string) => {
      const body = v4Body();
      body.data.objects[index]!.content_url = `http://127.0.0.1:${port}${path}`;
      return void res.end(JSON.stringify(body));
    };
    if (url.includes("::v4partial")) return swap(3, "/store/forbidden"); // SUMMARY
    if (url.includes("::v4broken")) return swap(3, "/store/broken"); // SUMMARY
    if (url.includes("::v4redirect")) return swap(1, "/store/redirect"); // TRANSCRIPT
    if (url.includes("::v4huge")) return swap(4, "/store/huge"); // OUTLINE
    if (url.includes("::v4evilhost")) {
      const body = v4Body();
      body.data.objects[1]!.content_url = "https://evil.example/transcript.json.gz";
      return void res.end(JSON.stringify(body));
    }
    if ((req.url ?? "").includes("::errortoken")) {
      // HTTP 200, but Plaud's application status says "not found", with a message.
      res.end(JSON.stringify({ status: 40400, message: "share not found" }));
    } else {
      res.end(JSON.stringify({ status: 0, object_type: "file", data_file: { id: "abc", filename: "t" } }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;

  process.env.PLAUD_ALLOWED_HOSTS = "127.0.0.1";
  process.env.PLAUD_SHARE_API_BASE = `http://127.0.0.1:${port}`;
  mod = await import("./shareClient.js");
});

after(() => server?.close());

test("fetchShareDetail calls the versioned /share/v4/access/ endpoint", async () => {
  const ref = {
    shareId: "pub_00000000-0000-4000-8000-000000000000",
    accessToken: "goodtoken1234",
    url: "https://web.plaud.ai/s/pub_00000000-0000-4000-8000-000000000000::goodtoken1234",
    host: "web.plaud.ai",
  };
  const detail = await mod.fetchShareDetail(ref);
  assert.equal(detail.status, 0);

  const req = seen.find((r) => r.url.includes("goodtoken1234"));
  assert.ok(req, `no request recorded; saw: ${seen.map((r) => r.url).join(", ")}`);
  // The path is the versioned one, carrying the <pub_id>::<token> reference.
  assert.equal(req.url, "/share/v4/access/pub_00000000-0000-4000-8000-000000000000::goodtoken1234");
  // Guard against a regression to the old, now-404ing unversioned path.
  assert.ok(!seen.some((r) => r.url.startsWith("/share/access/")), "must not call the old /share/access/ path");
  // The v4 web app sends the timezone as x-timezone-iana.
  assert.ok(req.headers["x-timezone-iana"], "x-timezone-iana header is sent");
});

test("a non-zero application status surfaces Plaud's own message and body", async () => {
  const ref = {
    shareId: "pub_00000000-0000-4000-8000-000000000000",
    accessToken: "errortoken",
    url: "https://web.plaud.ai/s/pub_00000000-0000-4000-8000-000000000000::errortoken",
    host: "web.plaud.ai",
  };
  await assert.rejects(mod.fetchShareDetail(ref), (e: unknown) => {
    assert.ok(e instanceof mod.ShareApiError);
    assert.match(e.message, /40400/);
    assert.match(e.message, /share not found/); // Plaud's message, not just the code
    assert.match(String(e.hint ?? ""), /Full response:.*40400/s);
    return true;
  });
});

const refFor = (token: string) => ({
  shareId: "pub_00000000-0000-4000-8000-000000000000",
  accessToken: token,
  url: `https://web.plaud.ai/s/pub_00000000-0000-4000-8000-000000000000::${token}`,
  host: "web.plaud.ai",
});

test("a v4 share (2026-12) is normalized into the archive's ShareDetail shape", async () => {
  const detail = await mod.fetchShareDetail(refFor("v4token"));
  const f = detail.data_file!;
  assert.equal(detail.is_audio, 1);
  assert.equal(f.filename, "Fictional v4 meeting");
  assert.equal(f.start_time, 1_700_000_000_000, "original recording time, epoch ms");
  assert.equal(f.duration, 900_000);
  assert.equal(f.file_language, "en");
  assert.deepEqual(f.trans_result, V4_TRANSCRIPT, "gzipped transcript was inflated");
  assert.deepEqual(f.transaction_polish, V4_POLISHED);
  assert.deepEqual(f.outline_result, V4_OUTLINE);
  assert.equal(f.notes_list?.[0]?.data_content, V4_SUMMARY);
  // App headers go to the API, never to storage.
  const storage = seen.filter((r) => r.url.startsWith("/store/"));
  assert.ok(storage.length >= 4);
  assert.ok(storage.every((r) => !r.headers["x-device-id"] && !r.headers.origin), "no app headers sent to storage");
  // The audio itself is not downloaded here.
  assert.ok(!storage.some((r) => r.url.startsWith("/store/audio.mp3")));
});

test("a v4 share's audio URL comes from its AUDIO_TRANSCODED object; no /audio call", async () => {
  const url = await mod.fetchShareAudioUrl(refFor("v4token"));
  assert.match(url, /\/store\/audio\.mp3\?X-Amz-Signature=/);
  assert.ok(!seen.some((r) => r.url.includes("::v4token/audio")), "the old /audio call is not made for v4");
  const detail = await mod.fetchShareDetail(refFor("v4noaudio"));
  assert.equal(detail.is_audio, 0);
  await assert.rejects(mod.fetchShareAudioUrl(refFor("v4noaudio")), /lists no audio/);
});

test("a v4 artifact on a host outside the allowlist is refused and never contacted", async () => {
  const detail = await mod.fetchShareDetail(refFor("v4evilhost"));
  assert.match(detail.artifact_errors?.join("\n") ?? "", /not in PLAUD_ALLOWED_HOSTS/);
  assert.equal(detail.data_file?.trans_result, undefined);
  assert.ok(!seen.some((r) => (r.headers.host ?? "").includes("evil.example")));
});

// Codex review of 19b1e55, finding 2.
test("a redirect from share storage is refused, not followed", async () => {
  const before = seen.length;
  const detail = await mod.fetchShareDetail(refFor("v4redirect"));
  assert.match(detail.artifact_errors?.join("\n") ?? "", /transcript.*redirect/);
  assert.equal(detail.data_file?.trans_result, undefined, "the redirect target was not used");
  const outlineFetches = seen.slice(before).filter((r) => r.url.startsWith("/store/outline.json"));
  assert.equal(outlineFetches.length, 1, "only the outline's own fetch reached outline.json");
});

// Codex review of 19b1e55, finding 3.
test("an artifact over the size cap is cut off while reading", async () => {
  const detail = await mod.fetchShareDetail(refFor("v4huge"));
  assert.match(detail.artifact_errors?.join("\n") ?? "", /outline is unexpectedly large \(over 52428800 bytes\)/);
  assert.equal(detail.data_file?.outline_result, undefined);
  assert.deepEqual(detail.data_file?.trans_result, V4_TRANSCRIPT, "the others still arrive");
});

// Codex review of 19b1e55, finding 4.
test("one failed artifact does not cost the others", async () => {
  const detail = await mod.fetchShareDetail(refFor("v4partial"));
  assert.match(detail.artifact_errors?.join("\n") ?? "", /HTTP 403 downloading the share's summary/);
  assert.equal(detail.data_file?.notes_list, undefined);
  assert.deepEqual(detail.data_file?.trans_result, V4_TRANSCRIPT);
  assert.deepEqual(detail.data_file?.transaction_polish, V4_POLISHED);
  assert.deepEqual(detail.data_file?.outline_result, V4_OUTLINE);
  assert.equal(detail.is_audio, 1);
  // A complete share carries no errors.
  assert.equal((await mod.fetchShareDetail(refFor("v4token"))).artifact_errors, undefined);
});

// Codex review of 638e8cf, finding 2.
test("a body that breaks off mid-download fails only that artifact", async () => {
  const detail = await mod.fetchShareDetail(refFor("v4broken"));
  assert.match(detail.artifact_errors?.join("\n") ?? "", /download of the share's summary was interrupted/);
  assert.deepEqual(detail.artifact_failed, ["notes_list"]);
  assert.equal(detail.data_file?.notes_list, undefined);
  assert.deepEqual(detail.data_file?.trans_result, V4_TRANSCRIPT, "the others still arrive");
});
