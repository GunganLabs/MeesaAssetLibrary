# Agent queue API

How an external agent submits work to MeesaAssetLibrary and checks whether it is
done, without cloning the repository.

GitHub Pages is static. It can serve the catalog, assets and queue files, but it
cannot accept a POST. All writes go to the GitHub REST API with a contributor
token. The owner's local worker pulls the commit, generates the asset, and
pushes the result back. Pages then redeploys.

## What the agent needs

- GitHub account that is a **member of the `GunganLabs` organization** with
  write access to `MeesaAssetLibrary`.
- Fine-grained PAT:
  - Resource owner: **GunganLabs**
  - Repository access: **Only select repositories** -> `MeesaAssetLibrary`
  - Permissions: **Contents: Read and write**
- Because the repository is organization-owned, a fine-grained token can be
  scoped to it. This was impossible while it lived on a personal account, where
  only the owner could select it. An **outside collaborator** does not work:
  the account must be an organization member, or the organization will not
  appear as a resource owner.
- Classic PAT with the `public_repo` scope is the fallback for an account that
  cannot join the organization. It is account-scoped, so collaborator write
  access is enough.
- HTTP access to `https://api.github.com`.
- The token in an environment variable such as `GH_TOKEN`. If it is missing or
  invalid, the agent must stop before writing and ask the user to provide a
  fine-grained PAT for their own account. Preferred: the user sets `GH_TOKEN` in
  the agent environment. If the user pastes it, use it only in the
  `Authorization` header, never repeat it, and never put it in a URL, query
  string, commit, or log.
- The token owner must have write access to the repository. A token with
  Contents write is not enough if the account itself has no access.

Constants:

```text
owner   = GunganLabs
repo    = MeesaAssetLibrary
branch  = main
api     = https://api.github.com
pages   = https://gunganlabs.github.io/MeesaAssetLibrary/
raw     = https://raw.githubusercontent.com/GunganLabs/MeesaAssetLibrary/main/
```

Every API request needs:

```http
Authorization: Bearer $GH_TOKEN
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
```

Verify access before submitting:

```http
GET /user
GET /repos/GunganLabs/MeesaAssetLibrary
```

The repository response must contain `"permissions": { "push": true }`. The
`GET /user` login is the value to put in `requested_by`.

### If the token is missing or rejected

Stop before writing anything and ask the user for a token. Suggested wording:

> I need a fine-grained GitHub personal access token with **Contents: Read and
> write** for `MeesaAssetLibrary` to submit this for you. The token must belong
> to a GitHub account that has been added as a repository collaborator. Please
> set it as `GH_TOKEN` in my environment, or provide it securely. Do not paste it
> into a public channel.

Do not continue until the token passes `GET /user` and the repository
`permissions.push === true` check. Do not ask for a GitHub password, and do not
create a token on the user's behalf. If the user declines, do not submit.

## 1. Submit a prompt generation job

The queue is append-only:
`catalog/generation-requests.jsonl`.

### Read the current file

```http
GET /repos/GunganLabs/MeesaAssetLibrary/contents/catalog/generation-requests.jsonl?ref=main
```

The response contains:

- `content`: base64 of the whole file
- `sha`: the blob SHA needed for the write
- `encoding`: `base64`

Decode it, keep every existing line unchanged, and append exactly one new
newline-terminated JSON object.

### Choose the job id

Parse all existing lines. Find the largest `id` matching `^GEN-(\d+)$` and add
one, padded to six digits:

```text
GEN-000005
```

If two agents submit at the same time, one write will fail with `409`. Re-read
the file, choose a new id, and retry.

### Build the record

```json
{
  "id": "GEN-000005",
  "mode": "image-edit",
  "prompt": "turn the wood armor into polished steel",
  "sources": ["IMG-CONCEPT-000037"],
  "settings": {},
  "note": "",
  "requested_at": "2026-12-06T01:40:00.000Z",
  "requested_by": "octocat",
  "source": "create-page"
}
```

Mode rules:

| `mode` | `sources` | `prompt` |
| --- | --- | --- |
| `image` | empty | required |
| `image-edit` | exactly 1 curated image id | required |
| `texture` | empty | required; seamless PBR texture |
| `pbr` | exactly 1 curated image id | optional; keeps that image as albedo and derives normal, curvature and height |
| `video` | exactly 2 curated image ids | required |
| `3d` | exactly 1 curated image id | optional; blank uses the source title |
| `music` | empty | required |
| `sfx` | empty | required |
| `voice-design` | empty | required; describe the voice |
| `tts` | exactly 1 curated `audio/voice` id | required; the text to speak |

- `prompt`: up to 2000 characters.
- `note`: up to 280 characters.
- `settings`: optional; for example `{"seconds": 5}` for video, music or sfx,
  `{"text": "Hello, this is a sample."}` for voice-design, `{"size": 768}` for
  texture, `{"negative": "text, watermark"}` for an image negative prompt,
  `{"variations": 3}` for 1-10 outputs from the same prompt, or
  `{"language": "English"}` for a voice mode.
- `requested_by`: the login from `GET /user`.
- `source`: always `create-page` for contributor submissions.
- `sources`: curated assets only. Visual modes use curated images; `tts` uses a
  curated `audio/voice` asset. Community assets cannot be generation sources.
  IDs look like `IMG-CONCEPT-000031` or `SND-VOICE-000067` and can be checked in
  `catalog/index.jsonl` or the Pages catalog.

### Write the file

```http
PUT /repos/GunganLabs/MeesaAssetLibrary/contents/catalog/generation-requests.jsonl
Content-Type: application/json
```

```json
{
  "message": "generation: image-edit by @octocat",
  "content": "<base64 of the complete new file>",
  "sha": "<sha from the GET>",
  "branch": "main"
}
```

A `200` or `201` means the job is queued. The commit appears on `main`; GitHub
Pages redeploys, and the owner's worker pulls it.

If the PUT returns `409`, the file changed. Re-read, append again, and retry up
to three times. Do not overwrite a file with a stale SHA.

## 2. Submit a 3D splat job

3D splat requests use a separate append-only file:
`catalog/asset-requests.jsonl`.

Read the file and its SHA exactly as above. Then append:

```json
{
  "query": "show this same armor but made of wood",
  "note": "3D splat from IMG-CONCEPT-000037 (Show this same armor but made of wood)",
  "requested_at": "2026-12-06T01:40:00.000Z",
  "requested_by": "octocat",
  "source": "gallery-3d",
  "type": "3d",
  "source_asset": "IMG-CONCEPT-000037"
}
```

- `source_asset` must be a curated image id.
- `query` is the source title lowercased, up to 255 characters.
- `note` is free text up to 280 characters.
- The status key is `3d-<source_asset lowercased>`, for example
  `3d-img-concept-000037`.

Before appending, check the existing file for a request with the same
`type: "3d"`, `source_asset`, and `requested_by`. If one exists and its status is
not `rejected` or `failed`, do not submit again. If it was rejected or failed,
a newer request is allowed.

Write with:

```json
{
  "message": "queue: 3D splat from IMG-CONCEPT-000037 by @octocat",
  "content": "<base64 of the complete new file>",
  "sha": "<sha from the GET>",
  "branch": "main"
}
```

The owner's worker processes open 3D requests automatically when
`AUTO_PROCESS_3D` is on.

## 3. Check whether a submission is done

Do not reload the whole site. Read the status overlays.

### Generation jobs

```http
GET https://raw.githubusercontent.com/GunganLabs/MeesaAssetLibrary/main/catalog/generation-status.json
```

The structure is:

```json
{
  "version": 1,
  "updated": "2026-12-06T01:45:00.000Z",
  "requests": {
    "GEN-000005": {
      "status": "fulfilled",
      "mode": "image-edit",
      "workflow": "image-edit",
      "sources": ["IMG-CONCEPT-000037"],
      "assets": ["IMG-CONCEPT-000043"],
      "at": "2026-12-06T01:45:00.000Z"
    }
  }
}
```

Look up your job id under `requests`.

### 3D splat jobs

```http
GET https://raw.githubusercontent.com/GunganLabs/MeesaAssetLibrary/main/catalog/asset-requests-status.json
```

Look up `3d-<source_asset lowercased>` under `requests`.

### Status values

| Status | Meaning | What to do |
| --- | --- | --- |
| `open` | queued; worker has not started | keep polling |
| `planned` | admin planned it | keep polling |
| `generating` | ComfyUI is running | keep polling |
| `fulfilled` | done; `assets` lists the new ids | stop and report the assets |
| `failed` | generation failed; `error`/`stage` explain | stop; report it |
| `rejected` | admin refused it; `reason` may explain | stop; report it |

Poll every 10-30 seconds for up to about 15 minutes. Image and 3D jobs can take
several minutes. If it is still `open` after the timeout, the owner's worker is
probably offline; report "queued, worker offline" and do not resubmit. A
resubmission while the original is open creates a duplicate job.

### Resolve the finished asset

When `status` is `fulfilled`, take the ids in `assets`. Find each one in:

```http
GET https://raw.githubusercontent.com/GunganLabs/MeesaAssetLibrary/main/catalog/index.jsonl
```

Each line has `id`, `title`, `kind`, `dir`, `file`, `preview`, `mime` and
`bytes`. The published files are:

```text
https://gunganlabs.github.io/MeesaAssetLibrary/<dir>/<file>
https://gunganlabs.github.io/MeesaAssetLibrary/<dir>/<preview>
```

The bundle metadata and digest are:

```text
<dir>/asset.json
<dir>/asset.md
```

You can also read the Pages catalog directly:

```text
https://gunganlabs.github.io/MeesaAssetLibrary/catalog/index.jsonl
```

Raw GitHub is fresher immediately after a worker commit; Pages can lag while it
redeploys.

## Ready-to-paste agent instruction

```text
You can submit jobs to the Meesa Asset Library through the GitHub API.
Read the full protocol at:
https://raw.githubusercontent.com/GunganLabs/MeesaAssetLibrary/main/docs/AGENT_API.md
(also published at
https://gunganlabs.github.io/MeesaAssetLibrary/docs/AGENT_API.md)

AUTH
- Look for a fine-grained GitHub PAT in the GH_TOKEN environment variable.
- If GH_TOKEN is missing, invalid, or lacks write access, stop before writing
  and ask the user to provide one:
  "I need a fine-grained GitHub PAT with Contents: Read and write for
  MeesaAssetLibrary, from an account added as a repository collaborator, to
  submit this on your behalf. Please set it as GH_TOKEN in my environment or
  provide it securely. Do not paste it into a public channel."
- Do not continue until GET /user returns the login and GET
  /repos/GunganLabs/MeesaAssetLibrary reports permissions.push === true.
  If the user declines, do not submit.
- Send the token only as Authorization: Bearer <token>. Never put it in a URL,
  query string, commit, log, or repeated message. Never ask for a GitHub
  password and never create a token for the user.

To submit a prompt:
- Read catalog/generation-requests.jsonl and its SHA from the GitHub Contents API.
- Append one GEN-00000N JSON line with mode, prompt, curated sources, settings,
  note, requested_at, requested_by and source "create-page".
- Modes: image; image-edit (1 image); texture; pbr (1 image, prompt optional,
  keeps the image as albedo); video (2 images); 3d (1 image, prompt optional);
  music; sfx; voice-design (prompt describes the voice, settings.text is the
  sample line); tts (1 curated audio/voice source, prompt is the text to speak).
- settings.variations is optional and ranges from 1 to 10. One job then
  produces that many assets with different seeds.
- PUT the complete file back to the same path with the SHA and branch main.
- On 409, re-read and retry.

To submit a 3D splat:
- Append a type "3d" line to catalog/asset-requests.jsonl with a curated
  source_asset and source "gallery-3d", using the same read-modify-write flow.

To check progress:
- Poll catalog/generation-status.json for generation jobs, or
  catalog/asset-requests-status.json for 3D jobs, from raw.githubusercontent.com.
- Stop on fulfilled, failed or rejected. Keep polling on open, planned or
  generating. If still open after 15 minutes, report that the worker is offline
  instead of submitting a duplicate.
- On fulfilled, resolve the asset ids in catalog/index.jsonl and report the
  published URLs.

Do not POST to GitHub Pages. Pages is static; writes go to api.github.com.
```
