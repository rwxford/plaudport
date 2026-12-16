# Plaud's public share API

Recorded from a real share page on **2026-09-14**, endpoint path re-verified
**2026-10-28** (Plaud moved it to `/share/v4/`). Unofficial and undocumented:
Plaud can change it without notice. All of it is isolated in `src/shareClient.ts`
so a change is a one-file fix. The fastest way to re-discover the paths after a
change is `npm run scan:har -- <a browser HAR of the share page>`.

No content from the observed recording appears here — field names and shapes only.

## 2026-12-15: the v4 response format

Same path, same no-auth model, **new response body**. Recorded from a
logged-out HAR of a share page (`npm run scan:har`), shapes only. The older
format below is still parsed if Plaud ever returns it.

```
GET /share/v4/access/<pub_id>::<token>        (no auth; web-app headers as before)
-> { status: 0, msg, data: {
       node: { node_id, name, created_at_show_ms, updated_at_show_ms },
       meta: { file_id, file_type: "REC", duration /*ms*/, task_status, start_time /*epoch ms*/ },
       objects: [ { object_id, object_type, content_id, content_url, mime_type,
                    language?, task_status?, relation_content_ids? }, … ],
       speaker_list: [],
       relation_content_mapping: { <content_id>: <presigned url> } } }
```

Each object is one artifact, downloaded from its presigned `content_url` on
`prod-plaud-content-storage.s3-accelerate.amazonaws.com` with no app headers:

| `object_type` | `mime_type` | Body |
|---|---|---|
| `AUDIO_TRANSCODED` | `audio/mpeg` | the MP3 — **replaces the `…/audio` call** |
| `TRANSCRIPT` | `text/vnd.plaud.transcript+json` | gzipped JSON array of utterances |
| `POLISHED_TRANSCRIPT` | `text/vnd.plaud.polished_transcript+json` | gzipped JSON array: `start_time, end_time, content, speaker, original_speaker, segment_uid` |
| `SUMMARY` | `text/vnd.plaud.summary+markdown` | Markdown |
| `OUTLINE` | `text/vnd.plaud.outline+json` | JSON array: `start_time, end_time, topic` |

`.json.gz` objects are stored gzipped and may be served **without** a
`content-encoding` header, so the client checks for the gzip magic bytes.
`src/shareClient.ts` maps this onto the older `ShareDetail` shape (`node.name`
→ `filename`, `meta.start_time`/`duration`, utterance arrays unchanged, the
summary as one note), so the archive files and formats are unchanged. The audio
URL is re-read from a fresh access call right before downloading, since it
expires. Every artifact host is checked against `PLAUD_ALLOWED_HOSTS`, and
redirects are refused rather than followed, so the allowlist sees every host
contacted. A text artifact is read as a stream and cut off at 50 MiB (and its
gzip output capped the same).

Each text artifact is fetched on its own. If one fails (an expired link, a
refused host, a body over the cap, a download that breaks off), the others and
the audio are still archived. On a re-fetch, an artifact that fails keeps the
copy saved by an earlier fetch. One with no earlier copy is missing: it goes in
`detail.json` as `artifact_errors` (with the field in `artifact_failed`) and in
the manifest as `artifactErrors`. An archive with `artifactErrors` is
incomplete: `import:audio`, `npm run import` (which then exits non-zero) and
the web UI refuse to upload it until a re-fetch completes it, and a clean
re-fetch clears the field.

Verified: unit tests, the fake-Plaud self-test, and a live `fetch:share` of a
real link (2026-12-15: audio, both transcripts and metadata archived).

## Authentication: none — but the request must look like the web app

A share link is its own authorisation. There is no bearer token, no cookie, no
login. The `<id>::<token>` pair in the URL is the credential — **treat a share
link like a password for that one recording**.

**However, the API rejects requests that don't look like they came from the web
app.** A minimal request with a valid link returns **403**. The working request
carries all of:

```
accept: application/json, text/plain, */*
accept-language: en-US,en;q=0.9
app-language: en
app-platform: web
edit-from: web
origin: https://web.plaud.ai
referer: https://web.plaud.ai/
timezone: <IANA zone, e.g. America/New_York>
x-timezone-iana: <same IANA zone; the v4 web app's header>
user-agent: <a real browser UA>
x-device-id: <client-generated hex>
x-request-id: <client-generated>
```

`x-device-id` and `x-request-id` are values the client invents; nothing is
authenticated by them. The gate is on *shape*, not identity — which also means a
403 is ambiguous: either the link was revoked, or Plaud changed what it expects.
`src/shareClient.ts` says both in its error, and prints the server's own message.

## Endpoints

Base: `https://api.plaud.ai` (override with `PLAUD_SHARE_API_BASE`)

### `GET /share/v4/access/<pub_id>::<token>`

Everything except the audio bytes. (Was `/share/access/<pub_id>::<token>` until
2026-10-28; the unversioned path now returns `{status:40400,"Share not found"}`
even for links that still open in a browser.)

```
{
  status: 0,              // 0 = OK. Non-zero is an error even with HTTP 200.
  object_type: string,
  owner_name: string,     // may be empty
  is_audio: 0 | 1,        // whether audio exists for this share
  is_trans: 0 | 1,        // whether a transcript exists
  is_ai_content: 0 | 1,
  is_mindmap: 0 | 1,
  data_file: {
    id: string,                  // 32-char hex
    filename: string,            // the recording's title
    is_trash: boolean,
    start_time: number,          // epoch milliseconds
    duration: number,            // milliseconds
    file_language: string,       // e.g. "en"
    trans_result: [              // the original transcript
      { content, speaker, original_speaker, start_time, end_time, embeddingKey }
    ],
    transaction_polish: [        // AI-cleaned transcript, same shape
      { content, speaker, start_time, end_time }
    ],
    outline_result: [ { topic, start_time, end_time } ],
    notes_list: [                // summaries / AI notes, one per tab in the UI
      { data_id, data_type, data_title, data_tab_name, data_content, data_link, data_error_code }
    ],
    download_link_map: {}        // empty in the observed response
  }
}
```

Utterance `start_time` / `end_time` are millisecond offsets from the start of
the recording.

### `GET /share/v4/access/<pub_id>::<token>/audio`

```
{ status: 0, temp_url: string }
```

`temp_url` is a presigned S3 link (observed: ~1.7 KB long, pointing at
`plaud-bucket.s3.us-west-2.amazonaws.com/audiofiles/<hash>.mp3`). It **expires** —
fetch it immediately before downloading, never cache it.

The bucket responds to range requests; the browser fetches with `Range` and gets
`206 Partial Content`, and the content type is `binary/octet-stream` rather than
`audio/mpeg`, so a naive "is this audio?" check on content type would reject it.

### Other observed hosts

| Host | Role |
|---|---|
| `api.plaud.ai` | the share API above |
| `plaud-bucket.s3.us-west-2.amazonaws.com` | audio bytes, presigned |
| `resource.plaud.ai` | thumbnails referenced by `og:image` |
| `web-static.plaud.ai` | the web app's own assets |

The first three are in the default `PLAUD_ALLOWED_HOSTS`.

## Behaviour worth knowing

**The share page serves two different documents.** Request it without a browser
`User-Agent` and you get a ~1.5 KB link-preview stub: meta tags only, no scripts,
no data. With a browser UA you get ~2.2 KB — still a shell, since the content is
fetched by JavaScript from the API above. Neither contains the transcript, so
scraping the HTML was never going to work.

**Meta tags leak the title.** `og:title`, `og:description` and `og:image` are
present in the stub, which is how link previews in Slack show a meeting's title.

**`status` is the real error channel.** HTTP 200 with `status != 0` means the
request failed — usually a revoked or malformed link. `src/shareClient.ts` treats
a non-zero `status` as an error.

## What this does *not* cover

Writing anything **into** a Plaud workspace. No upload endpoint has been observed
or tested; that remains the open question for both this feature and the
Personal→Team migration (`docs/PRD.md` M0).
