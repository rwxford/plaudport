#!/usr/bin/env node
/**
 * End-to-end self-test:  npm run demo
 *
 * Stands up a fake "share page" on your own machine that serves a real audio
 * file, writes the kind of browser recording (HAR) you'd capture from Plaud,
 * then runs the actual tools — scan:har and fetch:audio — against it and checks
 * the downloaded bytes are identical to what was served.
 *
 * If this passes, the machinery works on your machine and the only unknown left
 * is Plaud's real page. No Plaud account, no login, no network access needed.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const ROOT = process.cwd();
const DEMO_DIR = join(ROOT, "data", "demo");
const OUT_NAME = "demo-recording.wav";

let failures = 0;
const check = (ok, label, detail = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
  return ok;
};

/** Two seconds of a 440 Hz tone as a real .wav — so the result actually plays. */
function makeWav({ seconds = 2, rate = 22050, freq = 440 } = {}) {
  const samples = seconds * rate;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const fade = Math.min(1, Math.min(i, samples - i) / (rate * 0.05)); // avoid clicks
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 12000 * fade), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function main() {
  console.log("\n=== PlaudPort self-test ===\n");
  console.log(`Node ${process.version}`);
  if (Number(process.version.slice(1).split(".")[0]) < 20) {
    check(false, "Node 20 or newer", `you have ${process.version}`);
  } else {
    check(true, "Node version");
  }
  check(existsSync(join(ROOT, "node_modules")), "dependencies installed", "run: npm install");
  if (failures) process.exit(1);

  rmSync(DEMO_DIR, { recursive: true, force: true });
  mkdirSync(DEMO_DIR, { recursive: true });

  const audio = makeWav();
  const expected = createHash("sha256").update(audio).digest("hex");

  // A stand-in for Plaud's public share API, shaped like the real one
  // (recorded 2026-09-14 — see docs/SHARE-API.md).
  const SHARE_ID = "pub_00000000-0000-4000-8000-000000000000";
  const SHARE_TOKEN = "demo-token-not-a-real-one-0123456789";
  const detail = {
    status: 0,
    object_type: "file",
    owner_name: "Demo Owner",
    is_audio: 1,
    is_trans: 1,
    is_ai_content: 1,
    data_file: {
      id: "0".repeat(32),
      filename: "Demo meeting — self-test",
      start_time: 1789402715000,
      duration: 2000,
      file_language: "en",
      trans_result: [
        { start_time: 0, end_time: 1000, speaker: "Alex", content: "First line of the demo transcript." },
        { start_time: 1000, end_time: 2000, speaker: "Sam", content: "Second line." },
      ],
      transaction_polish: [{ start_time: 0, end_time: 2000, speaker: "Alex", content: "A polished line." }],
      outline_result: [{ start_time: 0, end_time: 2000, topic: "Demo topic" }],
      notes_list: [{ data_title: "Summary", data_content: "A demo summary." }],
    },
  };

  let audioLinkRequests = 0;
  let v4AccessRequests = 0;
  let v4SummaryExpired = true;
  let uploadCreates = 0;
  let port = 0;
  // Stand-in for the v4 upload flow (docs/UPLOAD-API.md).
  const uploaded = new Map();
  let confirmBody = null;
  let mergeBody = null;
  const uploadScopes = new Set();
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/media/recording.wav")) {
      res.writeHead(200, { "content-type": "audio/wav", "content-length": audio.length });
      res.end(audio);
    } else if (url.startsWith("/store/v4/")) {
      // Plaud v4 (2026-12): each share artifact is its own presigned object;
      // the .json.gz ones are stored gzipped with no content-encoding header.
      const v4 = {
        "/store/v4/transcript.json.gz": gzipSync(JSON.stringify(detail.data_file.trans_result)),
        "/store/v4/polished_transcript.json.gz": gzipSync(JSON.stringify(detail.data_file.transaction_polish)),
        "/store/v4/outline.json": JSON.stringify(detail.data_file.outline_result),
        "/store/v4/summary.md": "## Summary\n\nA demo summary.\n",
      }[url.split("?")[0]];
      if (url.startsWith("/store/v4/summary-expired.md")) {
        res.writeHead(403);
        res.end("Request has expired");
      } else if (url.startsWith("/store/v4/audio.mp3")) {
        res.writeHead(200, { "content-type": "audio/mpeg", "content-length": audio.length });
        res.end(audio);
      } else if (v4) {
        res.writeHead(200);
        res.end(v4);
      } else {
        res.writeHead(404);
        res.end();
      }
    } else if (url.includes("/access/") && (url.includes("::v4-demo-token") || url.includes("::v4-partial-token"))) {
      v4AccessRequests++;
      // The partial share's summary link has expired until the test "fixes" it.
      const summary = url.includes("::v4-partial-token") && v4SummaryExpired ? "summary-expired.md" : "summary.md";
      const at = (name) => `http://127.0.0.1:${port}/store/v4/${name}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        status: 0,
        msg: "success",
        data: {
          node: { node_id: "n_demo", name: "Demo v4 meeting", created_at_show_ms: Date.parse("2026-12-15T15:00:00Z") },
          meta: { file_id: "f_demo", file_type: "REC", duration: 2000, task_status: 1, start_time: Date.parse("2026-12-15T15:00:00Z") },
          objects: [
            { object_type: "AUDIO_TRANSCODED", mime_type: "audio/mpeg", content_url: at("audio.mp3?X-Amz-Signature=pretend") },
            { object_type: "TRANSCRIPT", language: "en", content_url: at("transcript.json.gz") },
            { object_type: "POLISHED_TRANSCRIPT", language: "en", content_url: at("polished_transcript.json.gz") },
            { object_type: "SUMMARY", language: "en", content_url: at(summary) },
            { object_type: "OUTLINE", language: "en", content_url: at("outline.json") },
          ],
        },
      }));
    } else if (url.includes("/access/") && url.endsWith("/audio")) {
      audioLinkRequests++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 0, temp_url: `http://127.0.0.1:${port}/media/recording.wav?signature=pretend` }));
    } else if (url.includes("/access/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(detail));
    } else if (url.startsWith("/upload/part")) {
      const partNumber = new URL(url, "http://x").searchParams.get("partNumber");
      const chunks = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        uploaded.set(Number(partNumber), body);
        res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
        res.end();
      });
    } else if (req.method === "GET" && url.includes("/file-app/v4/folders/children")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 0, data: { items: [
        { node_id: "n_demoRecordings", type: 1, system_folder_type: 1 },
        { node_id: "n_demoImports", type: 1, system_folder_type: 2 },
      ] } }));
    } else if (req.method === "GET" && url.endsWith("/user-app/profile/workspace/me")) {
      // Confirms the workspace the request is scoped to, as Plaud does.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 0, data: { basic: { workspace_id: req.headers["x-scope-id"] } } }));
    } else if (req.method === "POST") {
      if (url.includes("/file-app/v4/upload/")) uploadScopes.add(`${req.headers["x-scope-type"]}:${req.headers["x-scope-id"]}`);
      const chunks = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        res.writeHead(200, { "content-type": "application/json" });
        if (url.endsWith("/file-app/v4/upload/create")) {
          uploadCreates++;
          const parts = Math.max(1, Math.ceil(body.file_size / (5 * 1024 * 1024)));
          res.end(JSON.stringify({
            status: 0,
            data: {
              upload_id: "demo-upload-id",
              part_urls: Array.from({ length: parts }, (_, i) => `http://127.0.0.1:${port}/upload/part?partNumber=${i + 1}`),
              total_chunks: parts,
            },
          }));
        } else if (url.endsWith("/file-app/v4/upload/merge-part")) {
          mergeBody = body;
          res.end(JSON.stringify({ status: 0, data: { upload_id: body.upload_id } }));
        } else if (url.endsWith("/file-app/v4/upload/confirm-audio-web")) {
          confirmBody = body;
          res.end(JSON.stringify({
            status: 0,
            data: { file_id: "f_demo-file-id", upload_id: body.upload_id, node_id: "n_demo", task_status: 0 },
          }));
        } else {
          res.end(JSON.stringify({ status: 0, data: {} }));
        }
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  console.log(`\nFake share server on 127.0.0.1:${port}, serving ${(audio.length / 1024).toFixed(0)} KB of audio\n`);

  // 2. the browser recording you would capture from the real page
  const harPath = join(DEMO_DIR, "demo.har");
  writeFileSync(
    harPath,
    JSON.stringify({
      log: {
        entries: [
          {
            _resourceType: "xhr",
            request: { method: "GET", url: `http://127.0.0.1:${port}/api/share/detail?id=pub_demo`, headers: [], queryString: [] },
            response: { status: 200, content: { mimeType: "application/json", text: '{"title":"Demo meeting","transcript":[{"speaker":"A","text":"hello"}]}' } },
          },
          {
            _resourceType: "media",
            request: { method: "GET", url: `http://127.0.0.1:${port}/media/recording.wav?signature=pretend-signed-url`, headers: [], queryString: [] },
            response: { status: 200, content: { mimeType: "audio/wav", size: audio.length } },
          },
          {
            _resourceType: "script",
            request: { method: "GET", url: `http://127.0.0.1:${port}/assets/app.js`, headers: [], queryString: [] },
            response: { status: 200, content: { mimeType: "text/javascript", text: "noise" } },
          },
        ],
      },
    }),
  );

  const env = { PLAUD_ALLOWED_HOSTS: "127.0.0.1", PLAUD_DATA_DIR: DEMO_DIR };

  // 3. find the audio in that recording
  console.log("Step 1: finding the audio in the browser recording…");
  const scan = await run(["src/harScan.ts", harPath], env);
  check(scan.code === 0, "scan:har ran");
  check(/Audio \/ media requests \(1\)/.test(scan.out), "found exactly one audio request");
  check(!scan.out.includes("pretend-signed-url"), "did not print the signed URL to the screen");

  const scanJson = JSON.parse(readFileSync(join(DEMO_DIR, "har-scan.json"), "utf8"));
  check(scanJson.mediaRequests?.[0]?.url?.includes("pretend-signed-url"), "kept the full URL locally so the download works");

  // 4. download it
  console.log("\nStep 2: downloading it…");
  const fetched = await run(["src/fetchAudio.ts", "--from-scan", "--out", OUT_NAME], env);
  check(fetched.code === 0, "fetch:audio ran");

  const outPath = join(DEMO_DIR, "shares", OUT_NAME);
  const ok = check(existsSync(outPath), "audio file saved");
  if (ok) {
    const got = createHash("sha256").update(readFileSync(outPath)).digest("hex");
    check(got === expected, "downloaded bytes identical to what was served");
    const manifest = JSON.parse(readFileSync(`${outPath}.json`, "utf8"));
    check(manifest.sha256 === got, "checksum recorded correctly");
    check(manifest.bytes === audio.length, "size recorded correctly");
  }

  // 5. the real thing: fetch:share against the stand-in API
  console.log("\nStep 3: fetching a share end to end (metadata + transcript + audio)…");
  const shareEnv = {
    PLAUD_ALLOWED_HOSTS: "127.0.0.1",
    PLAUD_DATA_DIR: DEMO_DIR,
    PLAUD_SHARE_API_BASE: `http://127.0.0.1:${port}`,
  };
  const share = await run(["src/shareFetch.ts", `${SHARE_ID}::${SHARE_TOKEN}`], shareEnv);
  check(share.code === 0, "fetch:share ran");
  check(/2 utterances/.test(share.out), "read the transcript from the API");

  const shareDir = join(DEMO_DIR, "shares", `${SHARE_ID}-demo-meeting-self-test`);
  const transcript = existsSync(join(shareDir, "transcript.txt"))
    ? readFileSync(join(shareDir, "transcript.txt"), "utf8")
    : "";
  check(/\[0:00\] Alex: First line/.test(transcript), "wrote a readable transcript");
  check(existsSync(join(shareDir, "recording.md")), "wrote the markdown archive");

  const shareAudio = join(shareDir, "audio.mp3");
  if (check(existsSync(shareAudio), "downloaded the share's audio")) {
    const got = createHash("sha256").update(readFileSync(shareAudio)).digest("hex");
    check(got === expected, "share audio matches what the API served");
  }

  const again = await run(["src/shareFetch.ts", `${SHARE_ID}::${SHARE_TOKEN}`], shareEnv);
  check(/already archived/.test(again.out), "re-running skips the download instead of duplicating");
  check(audioLinkRequests === 1, "asked for the audio link exactly once across both runs");

  // 5b. the same, in Plaud's v4 share format (2026-12): one access call lists
  // presigned artifacts; there is no separate /audio call.
  const linkCallsBefore = audioLinkRequests;
  const v4Share = await run(["src/shareFetch.ts", `${SHARE_ID.replace(/0$/, "4")}::v4-demo-token`], shareEnv);
  check(v4Share.code === 0, "fetch:share ran on a v4-format share", v4Share.code === 0 ? undefined : v4Share.out.slice(-400));
  check(/2 utterances/.test(v4Share.out), "read the v4 transcript (a gzipped artifact)");
  const v4Dir = join(DEMO_DIR, "shares", `${SHARE_ID.replace(/0$/, "4")}-demo-v4-meeting`);
  const v4Audio = join(v4Dir, "audio.mp3");
  if (check(existsSync(v4Audio), "downloaded the v4 share's audio from its AUDIO_TRANSCODED object")) {
    check(createHash("sha256").update(readFileSync(v4Audio)).digest("hex") === expected, "v4 share audio matches what storage served");
  }
  check(/\[0:00\] Alex: First line/.test(existsSync(join(v4Dir, "transcript.txt")) ? readFileSync(join(v4Dir, "transcript.txt"), "utf8") : ""), "wrote the v4 transcript");
  check(audioLinkRequests === linkCallsBefore && v4AccessRequests >= 1, "no legacy /audio call for a v4 share");

  // 6. upload the archived audio into a stand-in workspace
  console.log("\nStep 4: importing the archived audio into a workspace…");
  // A fictional unsigned workspace token for a Personal workspace, valid an hour.
  const demoBearer = ["e30", Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, wid: "ws_demoPersonal", wtype: "0" })).toString("base64url"), "demo"].join(".");
  const importEnv = { ...shareEnv, PLAUD_AUTH: `Bearer ${demoBearer}`, PLAUD_DEVICE_ID: "demo-device", PLAUD_USER_TOKEN: "" };
  const imported = await run(["src/importAudio.ts", "--from-share", shareDir], importEnv);
  check(imported.code === 0, "import:audio ran");
  check(/Plaud file id: f_demo-file-id/.test(imported.out), "created a file record, reported with Plaud's own f_ id");

  const reassembled = Buffer.concat([...uploaded.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
  check(
    createHash("sha256").update(reassembled).digest("hex") === expected,
    "bytes reassembled from the uploaded parts match the original file",
  );
  check(Array.isArray(mergeBody?.parts) && mergeBody.parts.every((p) => p.etag && p.part_number), "merge-part sent etag + part_number per part");
  check(uploadScopes.size === 1 && uploadScopes.has("workspace:ws_demoPersonal"), "every upload call was scoped to the bearer's Personal workspace");
  {
    // S3 refuses to reassemble when any part but the last is under 5 MiB.
    const sizes = [...uploaded.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b.length);
    const oversized = sizes.slice(0, -1).every((n) => n >= 5 * 1024 * 1024);
    check(sizes.length === 1 || oversized, "every part but the last is at least 5 MiB");
  }
  check(confirmBody?.scene_source === 101, "confirm-audio-web sent scene_source 101");
  check(confirmBody?.target_node_id === "n_demoImports", "filed the recording under the Imports folder");
  check(/^f_[0-9a-f]{32}$/.test(confirmBody?.file_id ?? ""), "file_id minted as f_ + a UUIDv7 in hex");
  check(!/\.(mp3|wav)$/i.test(confirmBody?.file_name ?? ""), "file name sent without its extension");
  check(confirmBody?.start_time === Date.parse("2026-09-14T16:18:35.000Z"), "kept the ORIGINAL recording date, not the upload time");

  const finalManifest = JSON.parse(readFileSync(join(shareDir, "manifest.json"), "utf8"));
  check(finalManifest.importedFileId === "f_demo-file-id", "recorded the new file id in the archive manifest");
  check(finalManifest.importedFileIdPrefixed === "f_demo-file-id", "and does not add an of_ prefix to a v4 id");

  // Re-importing must not upload a second copy unless asked for one.
  const partsBefore = [...uploaded.values()].reduce((n, b) => n + b.length, 0);
  const secondImport = await run(["src/importAudio.ts", "--from-share", shareDir], importEnv);
  check(/Already imported/.test(secondImport.out), "a second import is refused");
  const partsAfter = [...uploaded.values()].reduce((n, b) => n + b.length, 0);
  check(partsAfter === partsBefore, "and uploaded nothing", `${partsBefore} -> ${partsAfter} bytes`);

  // --extra-copy re-uploads, and says it was already there rather than silently duplicating.
  const extraCopy = await run(["src/importAudio.ts", "--from-share", shareDir, "--extra-copy"], importEnv);
  check(/Imported again/.test(extraCopy.out), "an --extra-copy import says it imported again");
  check(/was already in Plaud as f_demo-file-id/.test(extraCopy.out), "and names the copy that was already there");

  // 6a. a v4 share with one expired artifact (Codex review of 19b1e55, #4):
  // the rest is archived, the audio is still fetched, and the incomplete
  // backup is not uploaded until a re-fetch completes it.
  {
    const partialId = SHARE_ID.replace(/0$/, "5");
    const partialDir = join(DEMO_DIR, "shares", `${partialId}-demo-v4-meeting`);
    const partial = await run(["src/shareFetch.ts", `${partialId}::v4-partial-token`], shareEnv);
    check(partial.code === 0, "fetch:share kept going when one v4 artifact failed", partial.code === 0 ? undefined : partial.out.slice(-400));
    check(/HTTP 403 downloading the share's summary/.test(partial.out), "and named the artifact that failed");
    check(existsSync(join(partialDir, "transcript.txt")), "the transcript was still archived");
    check(existsSync(join(partialDir, "audio.mp3")), "the audio was still downloaded");
    const partialManifest = JSON.parse(readFileSync(join(partialDir, "manifest.json"), "utf8"));
    check(partialManifest.artifactErrors?.length === 1, "the manifest records the incomplete backup");
    const createsBefore = uploadCreates;
    const refused = await run(["src/importAudio.ts", "--from-share", partialDir], importEnv);
    const refusedOk = refused.code !== 0 && /backup of this share is incomplete/.test(refused.out);
    check(refusedOk, "an incomplete backup is not imported", refusedOk ? undefined : refused.out.slice(-300));
    check(uploadCreates === createsBefore, "and nothing was uploaded");
    v4SummaryExpired = false;
    const completed = await run(["src/shareFetch.ts", `${partialId}::v4-partial-token`], shareEnv);
    const completedManifest = JSON.parse(readFileSync(join(partialDir, "manifest.json"), "utf8"));
    check(completed.code === 0 && completedManifest.artifactErrors === undefined, "a clean re-fetch clears the error");
    check(/Next: import it/.test(completed.out), "and offers the import again");

    // Codex review of 638e8cf, #1: a later failed refresh keeps the last good copy.
    v4SummaryExpired = true;
    const refreshed = await run(["src/shareFetch.ts", `${partialId}::v4-partial-token`], shareEnv);
    const keptManifest = JSON.parse(readFileSync(join(partialDir, "manifest.json"), "utf8"));
    const keptDetail = JSON.parse(readFileSync(join(partialDir, "detail.json"), "utf8"));
    check(/Kept the copy saved earlier/.test(refreshed.out), "a failed summary refresh says it kept the earlier copy");
    check(/A demo summary/.test(keptDetail.data_file?.notes_list?.[0]?.data_content ?? "") &&
      /A demo summary/.test(readFileSync(join(partialDir, "recording.md"), "utf8")), "and the saved summary is not erased");
    check(keptManifest.artifactErrors === undefined, "so the backup still counts as complete");

    // Codex review of 638e8cf, #3: `npm run import` exits non-zero when an
    // incomplete backup blocks the upload, and keeps the partial backup.
    const blockedId = SHARE_ID.replace(/0$/, "6");
    const createsBeforeBatch = uploadCreates;
    const blocked = await run(["src/importBatch.ts", `${blockedId}::v4-partial-token`], importEnv);
    const blockedOk = blocked.code !== 0 && /backup incomplete/.test(blocked.out);
    check(blockedOk, "import exits non-zero when an incomplete backup blocks the upload", blockedOk ? undefined : blocked.out.slice(-600));
    check(uploadCreates === createsBeforeBatch, "and uploads nothing");
    check(existsSync(join(DEMO_DIR, "shares", `${blockedId}-demo-v4-meeting`, "transcript.txt")), "while keeping the partial backup");
    v4SummaryExpired = false;
  }

  // 6b. a recording downloaded from somewhere else (Gong hands out WAV or MP4)
  console.log("\nStep 5: importing a downloaded recording (a stand-in for a Gong WAV)…");
  if (spawnSync("ffmpeg", ["-version"]).error) {
    console.log("  (skipped: ffmpeg not installed — `brew install ffmpeg` to run this step)");
  } else {
    uploaded.clear();
    confirmBody = null;
    const gongWav = join(DEMO_DIR, "Demo Gong call.wav");
    writeFileSync(gongWav, makeWav({ seconds: 3, freq: 330 }));
    const gong = await run(
      ["src/importBatch.ts", gongWav, "--title", "Demo Gong call", "--date", "2026-09-20 14:30"],
      importEnv,
    );
    check(gong.code === 0, "npm run import took the audio file", gong.code === 0 ? undefined : gong.out.slice(-400));
    check(/Converting WAV to MP3/.test(gong.out), "converted the WAV to MP3 before uploading");
    const sent = Buffer.concat([...uploaded.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
    check(
      sent.subarray(0, 3).toString("latin1") === "ID3" || (sent[0] === 0xff && (sent[1] & 0xe0) === 0xe0),
      "what was uploaded is an MP3, not the WAV",
    );
    check(confirmBody?.file_name === "Demo Gong call", "confirmed with the given title");
    check(confirmBody?.start_time === new Date(2026, 8, 20, 14, 30).getTime(), "dated with --date, read as local time");

    const importsDir = join(DEMO_DIR, "imports");
    const archived = existsSync(importsDir) ? readdirSync(importsDir).find((d) => d.endsWith("-demo-gong-call")) : undefined;
    const localManifest = archived ? JSON.parse(readFileSync(join(importsDir, archived, "manifest.json"), "utf8")) : {};
    check(localManifest.importedFileIdPrefixed === "f_demo-file-id", "archived the MP3 and recorded the Plaud file id");

    // The same download under another name must be recognised by its content.
    const bytesBefore = [...uploaded.values()].reduce((n, b) => n + b.length, 0);
    const renamed = join(DEMO_DIR, "renamed copy.wav");
    copyFileSync(gongWav, renamed);
    const again2 = await run(["src/importBatch.ts", renamed], importEnv);
    check(/Already in Plaud as f_demo-file-id/.test(again2.out), "a renamed copy of the same file is recognised");
    check([...uploaded.values()].reduce((n, b) => n + b.length, 0) === bytesBefore, "and nothing is uploaded again");

    // Without --date, a download's timestamp is the download day: say so.
    const undated = join(DEMO_DIR, "undated.wav");
    writeFileSync(undated, makeWav({ seconds: 1, freq: 550 }));
    const guess = await run(["src/importBatch.ts", undated, "--fetch-only"], importEnv);
    check(guess.code === 0 && /WARNING: that date is only when the file was saved/.test(guess.out), "warns when the date is only a guess");
  }

  // 7. guards
  console.log("\nStep 6: checking the safety guards…");
  const badHost = await run(["src/fetchAudio.ts", `http://127.0.0.1:${port}/media/recording.wav`], {
    PLAUD_DATA_DIR: DEMO_DIR,
  });
  check(badHost.code !== 0 && /not in PLAUD_ALLOWED_HOSTS/.test(badHost.out), "refuses hosts that aren't allowlisted");

  // Note: the default allowlist, not the demo's — otherwise the host guard fires
  // first and we never exercise the link parser.
  const badLink = await run(["src/shareProbe.ts", "https://web.plaud.ai/s/nonsense"], { PLAUD_DATA_DIR: DEMO_DIR });
  check(badLink.code !== 0 && /separator/.test(badLink.out), "rejects a malformed share link");

  const wrongSite = await run(["src/shareProbe.ts", "https://evil.example.com/s/pub_x::y"], { PLAUD_DATA_DIR: DEMO_DIR });
  check(wrongSite.code !== 0 && /not in PLAUD_ALLOWED_HOSTS/.test(wrongSite.out), "refuses a link to a non-Plaud site");

  // 8. v2 pull (P0): fake Plaud MCP server -> local archive, twice, then rebuild
  console.log("\nStep 7: pulling a library from a fake Plaud MCP server (v2 archive)…");
  await pullStep();

  server.close();

  console.log("\n" + "=".repeat(48));
  if (failures === 0) {
    console.log("ALL CHECKS PASSED.");
    console.log(`\nPlay the file it produced — it should be a 2-second tone:`);
    console.log(`  open "${outPath}"`);
    console.log(`\nThat file arrived exactly the way a real Plaud recording will:`);
    console.log(`browser recording -> find the audio -> download -> verify.`);
    console.log(`\nClean up when you're done:  rm -rf data/demo`);
  } else {
    console.log(`${failures} CHECK(S) FAILED — send me the output above.`);
  }
  process.exit(failures === 0 ? 0 : 1);
}


/**
 * P0-PLAN T11: `pull` against scripts/fake-plaud-mcp.mjs, twice — the second run
 * exercises a retried download, a late-synced recording found by the overlap
 * window, and a Plaud artifact that arrived late — then `index rebuild` must
 * reproduce the derived ledger tables exactly (FR14c).
 */
async function pullStep() {
  const fakeDir = join(DEMO_DIR, "fake-plaud");
  const archive = join(DEMO_DIR, "archive");
  mkdirSync(fakeDir, { recursive: true });
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 19); // zone-less, like Plaud
  const full = {
    transcript: { items: [{ speaker: "Speaker 1", content: "synthetic" }] },
    polish: { items: [{ speaker: "Speaker 1", content: "Synthetic." }] },
    outline: { items: [{ topic: "synthetic" }] },
    highlights: { items: [] },
    note: { items: [{ data_type: "auto_sum_note", data_content: "synthetic summary" }] },
  };
  const recs = [
    { id: "of_demo000001", name: "Demo A", start_at: day(2), created_at: day(2), duration: 60000, artifacts: full },
    { id: "of_demo000002", name: "Demo B", start_at: day(1), created_at: day(1), duration: 60000, audioFailures: 1, artifacts: { ...full, note: { after: 1, items: [{ data_content: "late note" }] } } },
    { id: "of_demo000003", name: "Demo late", start_at: day(6), created_at: day(6), duration: 60000, visibleFromRun: 2, artifacts: full },
  ];
  writeFileSync(join(fakeDir, "fixture.json"), JSON.stringify({ recordings: recs }));
  const env = {
    PLAUDPORT_ARCHIVE_ROOT: archive,
    PLAUDPORT_MCP_ENTRY: join(ROOT, "scripts", "fake-plaud-mcp.mjs"),
    PLAUDPORT_MCP_DIR: join(DEMO_DIR, "mcp"),
    PLAUD_ALLOWED_HOSTS: "127.0.0.1",
  };
  const Database = (await import("better-sqlite3")).default;
  const ledgerFile = join(archive, ".plaudport", "ledger.sqlite");
  const q = (sql, ...a) => {
    const db = new Database(ledgerFile, { readonly: true });
    try {
      return db.prepare(sql).all(...a);
    } finally {
      db.close();
    }
  };
  const dumpDerived = () =>
    [["recordings", "id"], ["recording_artifacts", "recording_id, artifact"], ["sync_lag_samples", "id"]]
      .map(([t, o]) => JSON.stringify(q(`SELECT * FROM ${t} ORDER BY ${o}`)))
      .join("\n");
  const row = (id) => q("SELECT * FROM recordings WHERE id=?", id)[0];

  const first = await run(["src/pullCli.ts", "--since", day(3).slice(0, 10)], env);
  check(first.code === 0, "first pull ran", first.code === 0 ? undefined : first.out.slice(-400));
  check(row("of_demo000001")?.audio_state === "audio_ok", "archived audio for a new recording, sha256 recorded");
  check(row("of_demo000002")?.audio_state === "audio_failed", "a failing download is recorded as audio_failed, not dropped");
  check(!row("of_demo000003"), "a recording not yet synced is not listed");
  check(!/of_demo|Demo /.test(first.out), "the run log carries counts, never ids or titles");

  // Fast-forward the retry clock by editing the MANIFEST (the authority): the
  // next pull's startup reconcile re-derives the ledger from it.
  const bDir = join(archive, row("of_demo000002").dir);
  const m = JSON.parse(readFileSync(join(bDir, "manifest.json"), "utf8"));
  m.states.audio.nextRetryAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(join(bDir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");

  const second = await run(["src/pullCli.ts"], env);
  check(second.code === 0, "second (ordinary) pull ran", second.code === 0 ? undefined : second.out.slice(-400));
  check(row("of_demo000002")?.audio_state === "audio_ok", "the failed download was retried by id and succeeded");
  check(row("of_demo000003")?.audio_state === "audio_ok", "the late-synced recording was found by the overlap window");
  // Issue #13: Plaud 4.0 can report created_at = start_at for a late sync (as
  // here), so only who FIRST discovered it says whether its lag is evidence.
  const by = (id) => q("SELECT first_seen_by b FROM sync_lag_samples WHERE id=?", id)[0]?.b;
  check(by("of_demo000003") === "ordinary" && by("of_demo000001") === "range", "discovery provenance recorded: ordinary pull vs --since backfill");
  const notes = q("SELECT state FROM recording_artifacts WHERE recording_id='of_demo000002' AND artifact='note'")[0];
  check(notes?.state === "present", "a Plaud note that arrived late was collected as a new revision");

  const before = dumpDerived();
  const rebuilt = await run(["src/indexCli.ts", "rebuild"], env);
  check(rebuilt.code === 0, "index rebuild ran");
  check(dumpDerived() === before, "index rebuild reproduced the derived ledger tables exactly");

  const reconcile = await run(["src/pullCli.ts", "--reconcile"], env);
  check(reconcile.code === 0 && / 0 new|new 0/.test(reconcile.out), "pull --reconcile finds no discovery defects");
  const rep = await run(["src/reportCli.ts", "--lag", "--verify-audio", "10"], env);
  check(rep.code === 0 && /3\/3 match/.test(rep.out), "report re-verified every archived audio hash");
  check(!/of_demo|Demo /.test(rep.out), "the report is redacted");
  check(/recommended overlap: insufficient evidence — 1 eligible sample\(s\), 20 needed/.test(rep.out), "report --lag gives no window from one ordinary-pull sample");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
