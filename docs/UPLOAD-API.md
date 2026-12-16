# Plaud's upload flow

Unofficial and undocumented. **Current flow: Plaud web app v4, recorded from a
real upload on 2026-12-15.** The original flow, recorded 2026-09-15, is kept at
the end under "Retired: the pre-v4 flow" for reference only; Plaud's web app no
longer uses it.

No values from the observed sessions appear here — endpoint shapes only.

## What changed in v4 (2026-12-15)

Plaud rebuilt its web API. Observed from a HAR of an upload through the web app
(`npm run scan:upload`), and from the web app's own upload code in that HAR:

| | Pre-v4 (2026-09) | v4 (2026-12) |
|---|---|---|
| Credentials | `Authorization` bearer + `x-pld-user` + `x-device-id` | `Authorization` bearer + `x-device-id`. **`x-pld-user` no longer appears on any request.** |
| Workspace | implied by the session | explicit per request: `x-scope-type: workspace` + `x-scope-id: ws_…`; the bearer is a **workspace token** naming its workspace (`wid`, `wtype`) |
| File API prefix | `/file/` | `/file-app/v4/` |
| Upload | `get_upload_presigned_url` → S3 → `merge_multipart` → `confirm_upload` | `upload/create` → S3 → `upload/merge-part` → `upload/confirm-audio-web` |
| New file id | returned by the server, bare, `of_`-prefixed elsewhere | **minted by the client**: `f_` + a UUIDv7 in hex |

Every other header the web app sends (`app-platform: web`, `app-language`,
`edit-from: web`, `x-request-id` (a UUID), `x-timezone-iana`, `traceparent`) is
client-invented. Upload calls also carry an `edit_from: web4` header.

## Which workspace: the bearer's own Personal workspace, confirmed by Plaud

`x-scope-id` decides where a recording lands, so PlaudPort never takes it from
whichever workspace the browser last had open.

**The v4 bearer is a workspace token.** Its JWT payload (readable locally, no
secret involved) carries `wid` (the workspace id, `ws_…`) and `wtype` (`"0"` or
`"1"`), alongside `exp`, `sub`, `mid`, `region` and others. Before each import
PlaudPort:

1. reads `wid` and `wtype` from the bearer, and refuses unless `wid` is a
   non-blank `ws_…` id and `wtype` is `"0"` (Personal);
2. confirms it with Plaud, read-only:

   ```
   GET https://api.plaud.ai/user-app/profile/workspace/me     (scoped to wid)
   -> { status: 0, data: { basic: { workspace_id, user_id, member_id, … }, kvs } }
   ```

   and refuses unless `basic.workspace_id` equals `wid`;
3. scopes every upload call to `wid`. An upload call without a valid scope is
   refused in code before anything is sent.

Evidence that type `0` is Personal (2026-12-15, the owner's account): the
web app's workspace list shows a type-`0` active one-member workspace and a
type-`1` inactive team workspace; the web app's upload from the Personal view
was scoped to the type-`0` one; and the bearer captured while viewing Personal
has `wtype "0"`. **Pending:** confirmation on an account where a team workspace
is active and selected (its bearer should carry `wtype "1"` and be refused).

`GET /team-app/workspaces/list?include_details=true` is **not** used: called
with the workspace bearer it answers `status -1: invalid request`, scoped or
not (the web app presumably authenticates it differently). An account-level
call (`/user-app/profile/account/me`) answers HTTP 401 to the same bearer.

The same confirmation is the connection check (`npm run check:auth`, the web
page's **Check connection**): it proves Plaud accepts the bearer and creates
nothing.

## The v4 sequence

### 1. Create an upload session

```
POST https://api.plaud.ai/file-app/v4/upload/create        (scoped)
{ file_name, file_size, file_type, file_extension }
   file_name: the title without extension; file_type: MIME, e.g. "audio/mpeg";
   file_extension: "mp3"

-> { status: 0, data: { upload_id, part_urls: [url, …], total_chunks, chunk_size? } }
```

`part_urls.length` must equal `total_chunks`. The web app splits on
`chunk_size` when given, otherwise **5 MiB**; S3 still requires every part but
the last to be at least 5 MiB. A 13.9 MB file produced three parts.

### 2. Send the bytes

```
PUT <part_url>        (prod-plaud-content-storage.s3-accelerate.amazonaws.com)
<raw bytes of that part>       -> ETag header
```

An expired part URL is refused by S3 (400/403, "Request has expired"). The web
app then asks for a fresh one and retries once:

```
POST https://api.plaud.ai/file-app/v4/upload/refresh-url   (scoped)
{ upload_id, part_number }  -> { status: 0, data: { part_url } }
```

(The web app can also proxy parts through `PUT /file-app/v4/upload/part`;
PlaudPort does not use it.)

### 3. Reassemble

```
POST https://api.plaud.ai/file-app/v4/upload/merge-part    (scoped)
{ upload_id, parts: [ { etag: "<quotes stripped>", part_number: 1 }, … ] }
-> { status: 0, data: { upload_id } }
```

Note the field names changed from v1's `Etag`/`PartNumber`.

### 4. Create the recording

```
POST https://api.plaud.ai/file-app/v4/upload/confirm-audio-web   (scoped)
{ file_id, upload_id, file_name, start_time, scene_source: 101, target_node_id: <Imports folder node> }
-> { status: 0, data: { file_id, upload_id, node_id, folder_node_id, task_status, version_ms } }
```

- `file_id` is **minted by the client**: `f_` + the 16 bytes of a UUIDv7 in hex
  (the web app's `backendFileId`; the leading 48 bits are the time in ms, so
  observed ids sort by creation time).
- `start_time` is epoch ms and dates the recording: pass the original meeting time.
- `target_node_id` is the folder the recording is created in. The web app
  uploads into the **Imports** system folder, which it finds among the root's
  children:

  ```
  GET https://api.plaud.ai/file-app/v4/folders/children?node_id=root&page_size=100   (scoped)
  -> { status: 0, data: { items: [ { node_id, type /*1 folder, 2 file*/, system_folder_type, … } ], next_cursor } }
  ```

  `system_folder_type` (web app enum): `0` normal, `1` Recordings, `2` **Imports**,
  `4` Trash, `5` sync conflicts, `6` Welcome. PlaudPort sends the Imports
  folder's `node_id`, or omits `target_node_id` if there is none. Sending
  `"root"` (as a capture from the top-level view does) puts each recording in
  its own new top-level folder — observed 2026-12-15 for both a web upload and
  a PlaudPort import.

  **Verified live 2026-12-16:** with the Imports folder as target, the
  recording lands in Imports, but Plaud still wraps it in a new folder named
  after the recording: `Imports/<title>/<recording>`. The request body matches
  the web app's field for field (its `iW()` only maps an empty target to
  `root`), so the wrapper folder is created by Plaud's server on every audio
  upload, not by anything the client sends.
- Optional fields the web app can send: `conflict_strategy` (e.g. `keep_both`)
  and `file_info.tag_ids`.
- A title already in use is refused with body `status -1800413` (and a
  `suggested_name`). Nothing is created; by default PlaudPort reports it rather
  than silently renaming. An explicit extra copy (`--extra-copy`, or **Import
  again** on the web page) sends `conflict_strategy: "keep_both"`.
- Before sending any bytes, PlaudPort checks that the part URLs cover the whole
  file (the last part must end at the file size).
- There is no `file_md5` in the reply any more, so the checksum comparison
  `import:audio` used to print is gone.

Verified so far: automated tests and the fake-Plaud self-test against these
shapes. **Live verification of a PlaudPort upload on v4 is pending** (owner).

## Authentication: the `Authorization` bearer

The bearer is what authenticates every call, then and now. The 2026-12 HAR again
shows no `Authorization` on any request because Chrome's sanitized export strips
it; DevTools shows it live (`Authorization: Bearer …`).

History: **corrected 2026-09-15.** This document first claimed `x-pld-user` was the
credential, because the HAR it was derived from showed no `Authorization` or
`Cookie` header on any request. That was an artifact of the export: Chrome's
**"Export HAR (sanitized)" strips both**. Checking the same request live in
DevTools shows an `Authorization: Bearer …` header *and* a session cookie.

Pre-v4, `x-pld-user` accompanied the requests that touched the owner's data, but it did
not authenticate them on its own — sending it alone returns
`401 {"detail":"Not authenticated"}`, FastAPI's message for a security
dependency (`HTTPBearer`) finding nothing it recognises.

### The bearer expires in about a day

Observed: a token copied one afternoon was rejected ~24 hours later with
`status -419: workspace token expired`. It is a JWT, so its `exp` claim can be
read locally without any network call — `npm run check:auth` prints the expiry,
and `import:audio` refuses before uploading rather than after.

`npm run set:auth` reduces the chore to: copy the header value, run one command.
It validates the token and reports the new expiry rather than writing whatever
was on the clipboard.

Fully automating it needs one of:

1. **Plaud's own refresh call.** One candidate endpoint is known by name:
   `POST api.plaud.ai/auth/access-token-other-web`. Only its **CORS preflight**
   has been captured so far, which carries neither request body nor response —
   so whether it takes a long-lived refresh token, or re-presents a Google/Apple
   SSO assertion, is still unknown. See "Is there a refresh token?" below.
2. ~~**A login endpoint.**~~ **Ruled out (2026-09-16).** The account signs in
   with Google/Apple SSO only, and Plaud's settings offer no way to add a
   password. There is no `email + password` to trade for a token, so this route
   does not exist for this account.
3. **Reading the browser's own copy** out of Chrome's local storage. Possible on
   macOS, but it means a tool rummaging in a browser profile for a credential —
   a meaningful step up in intrusiveness for a daily convenience.

### Is there a refresh token?

Unknown, and worth settling before building anything. Tracked in
[issue #1](https://github.com/rwxford/plaudport/issues/1). Two cheap checks, in order:

1. **Look at where the web app keeps its credentials.** DevTools →
   **Application** → **Storage** → **Local Storage** → `https://web.plaud.ai`.
   A token the app can re-present after a reload has to survive a reload, so it
   lives here, in Session Storage, or in a cookie. To list what is there without
   exposing any of it, run this in the **Console** — it prints key *names* and
   value *lengths* only, and is safe to paste back:

   ```js
   Object.keys(localStorage).map(k => `${k} (${localStorage[k].length})`).join('\n')
   ```

   A key named for a refresh token, or one holding a second JWT with a far-off
   `exp`, answers the question immediately.

2. **Capture the POST, not the preflight.** In the Network list,
   `access-token-other-web` appears twice: `OPTIONS` (the preflight) and the
   real `POST` directly beneath it. Right-click the **POST** → Copy → Copy as
   cURL, then `npm run scan:curl`. Its request body field names say what the
   endpoint consumes.

   The catch: `scan:curl` describes the *request*. If the reply is what carries
   a fresh bearer, read it in the Network panel's **Response** tab and report
   only the **key names**, never the values.

If neither turns up a refresh token, the honest conclusion is that unattended
renewal needs a browser, and `npm run set:auth` — copy the header, run one
command — is the right place to stop.

**Lesson for the next capture:** always export with *"with sensitive data"*, and
treat a capture with no auth headers as suspect rather than informative.
`scan:upload` now says so when it sees one.

## Retired: the pre-v4 flow (2026-09 to 2026-12)

Kept for reference. None of this is used since 2026-12-15.

### The other headers (pre-v4)

**`x-pld-user`** accompanied the write endpoints but does not authenticate them
— that is the bearer's job, per the correction above. It appears on exactly the
requests that touch the owner's data (`get_upload_presigned_url`, the S3 PUTs,
`merge_multipart`, `confirm_upload`, `ai/label`) and is absent from the ones
that don't (`user/language`, `share/*/get`, `team-app/workspaces/can-create`),
so it reads as *which* account, not *whether* you may.

Treat it as a full-access credential: it belongs in `.env` or the macOS Keychain,
never in the repo, never in a paste.

The same `x-device-id` / `x-request-id` client-invented headers ride along, as
with the share API.

### The sequence (pre-v4)

An import was **four** real requests. Everything else in a capture is Sentry
telemetry (`guardian-web.plaud.ai`) and CORS preflights.

#### 1. Ask where to put it

```
POST https://api.plaud.ai/file/get_upload_presigned_url
{ filesize, file_type }

-> { status: 0, message, data: { part_urls: [url, ...], upload_id, object_name } }
```

`part_urls` is one presigned S3 URL per part. A 9.3 MB file produced **two**
parts: the part size is **5 MiB (5,242,880 bytes)**, and the server hands back
exactly as many URLs as it wants parts.

**The file must be split on 5 MiB boundaries — not into equal chunks.** S3
requires every part except the last to be at least 5 MiB, so splitting 9.3 MB
into two equal 4.6 MB halves produces parts S3 will not reassemble. Plaud
surfaces that as `merge_multipart` returning `status 500: internal error`, which
says nothing about the real cause.

#### 2. Send the bytes

```
PUT <part_url>        (plaud-bucket.s3-accelerate.amazonaws.com)
<raw bytes of that part>
```

Query carries the AWS signature plus `partNumber` and `uploadId`. Note the host:
**s3-accelerate**, different from the `s3.us-west-2` host that *serves* share
audio.

Each PUT returns an **ETag** header, which step 3 needs.

#### 3. Reassemble

```
POST https://api.plaud.ai/file/merge_multipart
{ upload_id, object_name, parts }

-> { status: 0, data: { object_name, upload_id } }
```

```
parts: [ { Etag: "<md5 hex, quotes stripped>", PartNumber: 1 }, ... ]
```

Note the capitalisation: `Etag` and `PartNumber`, not `ETag`/`part_number`.
The ETag comes from each PUT's response header.

#### 4. Create the file record

```
POST https://api.plaud.ai/file/confirm_upload
{ upload_id, object_name, scene, is_tmp, support_mul_summ,
  file_type, filename, start_time, session_id, serial_number, timezone }

-> { status: 0, data: { id, workspace_id, owner_member_id, filename, filesize,
                        file_md5, fullname, location, version, ... } }
```

This is the one that makes the recording exist. `data.id` is the new file id —
the handle for verifying the import afterwards through the official Plaud MCP.

**Mind the prefix.** `confirm_upload` returns a bare id like
`e3732bd1…`, but Plaud's file ids carry an `of_` prefix everywhere else,
including the MCP — where the bare form returns 404. Same id, two spellings.

`filename`, `start_time` and `timezone` are ours to set, which means an imported
share can carry **its original title and recording date** rather than the date it
was uploaded.

#### The confirm_upload constants

| Field | Value | Note |
|---|---|---|
| `scene` | `101` | web import |
| `is_tmp` | `0` | |
| `support_mul_summ` | `true` | |
| `file_type` | `"MP3"` | uppercase |
| `filename` | title **without** extension | the web app sent `"audio"` for `audio.mp3` |
| `start_time` | epoch ms | ours to choose — use the original recording time |
| `timezone` | **number**, e.g. `-4` | a UTC offset, *not* the IANA string the share API's header wants |
| `session_id` | **integer**, `0` for a web import | NOT the UUID-shaped `session_id` that `/file/welcome` returns — same name, different thing. Sending a UUID gets `422 int_parsing`. |
| `serial_number` | a UUID **string** | 36 chars; nothing ties it to hardware |

The two are easy to mix up, and a capture makes it worse: a redacting scanner
shows a masked string with its length (`<masked:36>`) but a masked number without
one (`<masked>`). That distinction is the only hint in the capture that
`session_id` is numeric.

## Automatic credentials from Chrome

Use [Chrome credential sync](CHROME-AUTH.md) to save the `authorization` and
`x-device-id` headers together (plus `x-pld-user` if Plaud ever sends it again),
directly from a live Plaud request into the private Application Support
credential store. PlaudPort reads
it automatically. This replaces daily manual header copying. It does not
implement the still-unknown token-refresh endpoint: Plaud's web app remains
responsible for obtaining a current session.

## Capturing credentials by hand

If the extension cannot capture (for example after another Plaud API change):

1. Sign in at web.plaud.ai, open DevTools → **Network**, filter on `api.plaud.ai`,
   and reload your Personal recordings list.
2. Click a `/file-app/v4/…` request → **Headers** → **Request Headers** → copy
   the `Authorization` value, and run `npm run set:auth` (it reads the clipboard).
3. Optionally set `PLAUD_DEVICE_ID` in `.env` to that request's `X-Device-Id`.

A fresh bearer set this way wins over an **expired** one saved by the extension;
an unexpired extension bearer still wins over `.env`.

## Still unknown

Whether a transcript can be **attached** to the created file. Nothing in the
observed capture wrote one, because a hand-import has no transcript to write.
Finding out means capturing an edit of a transcript in the web app.

Confirmed by importing for real: an uploaded file has **no transcript** until the
owner asks Plaud to produce one. Transcription is not automatic on import.

If it cannot be attached, an imported recording gets re-transcribed by Plaud and
the original transcript stays only in the local archive — which is why
`fetch:share` saves it regardless.
