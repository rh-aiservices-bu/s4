# Objects API

Manage S3 objects: upload, download, list, delete, and view operations.

## Base64 Encoding

All object keys and paths in URLs **must be Base64-encoded** to safely handle special characters (slashes, spaces, etc.).
Use URL-safe Base64; see [Base64 URL Encoding](./README.md#base64-url-encoding).

**Encoding**:

```bash
# Linux/macOS
echo -n "models/llama-2-7b/config.json" | base64 | tr '+/' '-_' | tr -d '=\n'

# Result: bW9kZWxzL2xsYW1hLTItN2IvY29uZmlnLmpzb24
```

**Decoding** (backend handles automatically):

```javascript
const decoded = Buffer.from(encoded, 'base64').toString('utf8');
```

---

## List Objects

List objects in a bucket with optional prefix filtering and pagination.

**Endpoint**: `GET /api/objects/:bucketName[/:encodedPrefix]`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `bucketName` - Bucket name (not encoded)
- `encodedPrefix` - Base64-encoded prefix (optional)

**Query Parameters**:

- `maxKeys` - Maximum objects to return (default: 500, max: 2000)
- `continuationToken` - Token for pagination
- `q` - Search query, up to 1024 bytes of any text. It is compared with the names in the listed folder (not with
  paths, so text with `/` matches nothing), ignoring case and whether an accent is composed or decomposed (`ß` matches `SS`, and `ς` matches `σ`). Match
  positions in `filter.matches` count in the name as it is compared: lower case, composed (NFC), with `ß` as `ss`.
- `mode` - Search mode: `startsWith` or `contains` (default: `contains`)
- `autoBroaden` - Auto-switch to contains if startsWith returns no results (default: `false`)

**Empty folders**: S3 has no folders of its own. To keep an empty one, the web page stores an empty object named
`.s3keep` in it (copies of empty folders to S3 do the same). The API lists it like any other object. The web page
hides it as long as it is empty.

**Request**:

```bash
# List all objects in bucket
curl "http://localhost:5000/api/objects/my-bucket" \
  -H "Authorization: Bearer $TOKEN"

# List with prefix (encoded)
prefix=$(echo -n "models/" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/objects/my-bucket/$prefix" \
  -H "Authorization: Bearer $TOKEN"

# Search for files containing "config"
curl "http://localhost:5000/api/objects/my-bucket?q=config&mode=contains" \
  -H "Authorization: Bearer $TOKEN"
```

**Response** (200 OK):

```json
{
  "objects": [
    {
      "Key": "models/config.json",
      "LastModified": "2024-01-15T10:30:00.000Z",
      "Size": 1024,
      "ETag": "\"abc123...\"",
      "StorageClass": "STANDARD"
    }
  ],
  "prefixes": [
    {
      "Prefix": "models/llama-2-7b/"
    }
  ],
  "isTruncated": true,
  "nextContinuationToken": "TOKEN_FOR_NEXT_PAGE",
  "filter": {
    "q": "config",
    "mode": "contains",
    "matches": {
      "objects": {
        "models/config.json": [[7, 13]]
      }
    },
    "scanPages": 3,
    "partialResult": false
  }
}
```

**Search Modes**:

- `startsWith` - Fast, matches beginning of filename
- `contains` - Slower, scans multiple pages, rate-limited (5/min)

A search answers for a part of a large folder: one `contains` request looks at up to 2,500 entries. While
`isTruncated` is `true`, repeat the request with `nextContinuationToken` to search on, also when a page has no matches.

---

## Upload Object

Upload a file to S3 with streaming support and real-time progress.

**Endpoint**: `POST /api/objects/upload/:bucketName/:encodedKey`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `bucketName` - Bucket name (not encoded)
- `encodedKey` - Base64-encoded object key

**Request**:

```bash
# Upload file
key=$(echo -n "models/config.json" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X POST "http://localhost:5000/api/objects/upload/my-bucket/$key" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@config.json"
```

A request stores one file: the first one. Any further file in the same request is read and discarded, so send one
request per file.

**Response** (200 OK):

```json
{
  "message": "Object uploaded successfully"
}
```

**Upload Progress and Abort**: see [Upload Progress (SSE)](#upload-progress-sse) and
[Abort an Upload](#abort-an-upload).

**Error Responses**:

**413 Payload Too Large**:

```json
{
  "error": "PayloadTooLarge",
  "message": "File too large. Maximum size is 20.00 GB"
}
```

**507 Insufficient Storage**:

```json
{
  "error": "InsufficientStorage",
  "message": "Not enough disk space"
}
```

---

## Create Folder

S3 has no folders: an empty one is kept by a marker object, `<folder>/.s3keep`. This request creates
it without replacing anything.

**Endpoint**: `POST /api/objects/folder/:bucketName/:encodedKey`, where the key is the folder's path.

**Responses**:

- `200`: `{ "message": "Folder created" }`
- `409`: `{ "error": "FolderExists", ... }` when there is any object in the folder. Of two requests at
  the same time, one gets this answer too.

The marker is stored with `If-None-Match: *`. A service that answers this with "not implemented" gets a
plain upload after the check, so a request at the very same moment is not noticed there.

## Download Object

Download an object from S3 with streaming support.

**Endpoint**: `GET /api/objects/download/:bucketName/:encodedKey`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `bucketName` - Bucket name (not encoded)
- `encodedKey` - Base64-encoded object key

**Request**:

```bash
key=$(echo -n "models/config.json" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/objects/download/my-bucket/$key" \
  -H "Authorization: Bearer $TOKEN" \
  -o downloaded.json
```

**Response Headers**:

```
Content-Type: application/json
Content-Length: 1024
Content-Disposition: attachment; filename="config.json"; filename*=UTF-8''config.json
```

**Response Body**: File content (streamed)

**Error Responses**:

**404 Not Found**:

```json
{
  "error": "NoSuchKey",
  "message": "The specified key does not exist"
}
```

---

## Delete Object

Delete one object, or a folder with all its contents.

**Endpoint**: `DELETE /api/objects/:bucketName/:encodedKey`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `bucketName` - Bucket name (not encoded)
- `encodedKey` - Base64-encoded object key, or folder name ending with `/`

The name decides what is deleted:

- **Without a final `/`**: exactly that object. Objects whose names merely start with it are kept.
- **With a final `/`**: the folder, that is every object whose name starts with it.

**To delete a folder, the final `/` is required.** Without it the request names a single object, so it answers success
and leaves the folder in place. Earlier versions deleted every object whose name started with the given name.

A folder delete removes the objects that the storage engine lists, so multipart objects in versioned buckets, names
starting with a dot at the bucket root and objects added meanwhile may remain; each can be deleted by its name.

**Request**:

```bash
# Delete single object
key=$(echo -n "models/config.json" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X DELETE "http://localhost:5000/api/objects/my-bucket/$key" \
  -H "Authorization: Bearer $TOKEN"

# Delete folder (note the final slash)
prefix=$(echo -n "models/old/" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X DELETE "http://localhost:5000/api/objects/my-bucket/$prefix" \
  -H "Authorization: Bearer $TOKEN"
```

**Response** (200 OK) for a single object. As in S3, deleting a name that does not exist also succeeds:

```json
{ "message": "Object deleted successfully", "count": 1 }
```

**Response** (200 OK) for a folder:

```json
{ "message": "Successfully deleted 2 object(s)", "count": 2 }
```

A folder with nothing listed in it answers `"count": 0`.

**Response** (500) if some objects of a folder could not be deleted. `count` is the number deleted:

```json
{ "error": "DeleteIncomplete", "message": "Deleted 1 object(s), but 1 could not be deleted (AccessDenied)", "count": 1 }
```

---

## View Object

Get object metadata and content preview.

**Endpoint**: `GET /api/objects/view/:bucketName/:encodedKey`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `bucketName` - Bucket name (not encoded)
- `encodedKey` - Base64-encoded object key

**Request**:

```bash
key=$(echo -n "models/config.json" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/objects/view/my-bucket/$key" \
  -H "Authorization: Bearer $TOKEN"
```

**Response** (200 OK):

```json
{
  "metadata": {
    "key": "models/config.json",
    "size": 1024,
    "lastModified": "2024-01-15T10:30:00.000Z",
    "contentType": "application/json",
    "etag": "\"abc123...\""
  },
  "preview": {
    "available": true,
    "content": "{\n  \"model\": \"llama-2-7b\",\n  ...\n}",
    "truncated": false
  }
}
```

**Preview Support**:

- Text files: Full content up to 1MB
- JSON: Formatted with syntax highlighting
- Images: Base64-encoded data URL
- Binary files: No preview (`available: false`)

---

## HuggingFace Import

Import a model from HuggingFace Hub to S3 or local storage, optionally selecting a subset of the repository's files with glob patterns.

**Endpoint**: `POST /api/objects/huggingface-import`

**Authentication**: Required (when enabled)

**Request Body**:

| Field             | Type            | Required          | Description                                                                |
| ----------------- | --------------- | ----------------- | -------------------------------------------------------------------------- |
| `modelId`         | string          | yes               | HuggingFace repository ID (e.g. `meta-llama/Llama-2-7b-hf`)                |
| `destinationType` | `s3` \| `local` | no (default `s3`) | Where the files are written                                                |
| `bucketName`      | string          | for `s3`          | Destination bucket                                                         |
| `prefix`          | string          | no (`s3` only)    | Key prefix inside the bucket                                               |
| `localLocationId` | string          | for `local`       | Local storage location ID                                                  |
| `localPath`       | string          | for `local`       | Path inside the local location                                             |
| `hfToken`         | string          | no                | Token for private/gated models. Omit it to use the saved HuggingFace token |
| `include`         | string[]        | no                | Up to 100 glob patterns; only matching files are downloaded                |
| `exclude`         | string[]        | no                | Up to 100 glob patterns; matching files are dropped (wins over `include`)  |

`***REDACTED***`, which the [Settings API](settings.md) returns in place of a saved token, also
stands for that token here. With none saved it fails with `400 InvalidHfToken`.

**Pattern selection rules**:

Patterns are matched against each file's full repository-relative path (the HuggingFace `rfilename`), case-sensitively, with dotfiles matched.

| Pattern            | Meaning                                              |
| ------------------ | ---------------------------------------------------- |
| `*.safetensors`    | Files in the repository root only — `*` stops at `/` |
| `**/*.safetensors` | Files at any depth, including the root               |
| `?`                | Exactly one character                                |

- An absent or empty `include` list selects every file; otherwise a file is kept when **any** include pattern matches.
- A file is dropped when **any** exclude pattern matches, regardless of `include`.
- Pattern entries are trimmed before matching; an entry that is empty after trimming is a validation error.
- A leading `!` is rejected: there is no negation syntax (use `exclude` instead).
- Brace expansion (`{a,b}`) is rejected: list the patterns separately instead.
- A selection that matches no files returns `400`.

**Request**:

```bash
curl -X POST http://localhost:5000/api/objects/huggingface-import \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "modelId": "meta-llama/Llama-2-7b-hf",
    "destinationType": "s3",
    "bucketName": "models",
    "prefix": "llama-2-7b",
    "include": ["**/*.safetensors"],
    "exclude": ["*.gguf"]
  }'
```

**Response** (200 OK):

```json
{
  "message": "Model import started",
  "jobId": "transfer-…",
  "sseUrl": "/transfer/progress/transfer-…",
  "fileCount": 2,
  "excludedCount": 1
}
```

`fileCount + excludedCount` equals the total number of files in the repository. Files are written to `s3:<bucket>/<prefix>/<modelId>/<rfilename>` or `local:<location>/<path>/<modelId>/<rfilename>`.

**Errors**:

- `400` with `{ "error": "ValidationError", "message": "..." }` when `include`/`exclude` is not a list of at most 100 non-empty patterns of at most 512 characters, without negation and without brace expansion (the message starts with the offending field name), or when no file matches: `No files in <modelId> match the include/exclude filters`.
- `403` with `{ "error": "HuggingFaceAccessDenied", "message": "..." }` when the model is gated and no valid HuggingFace token is available, or when Hugging Face refuses the question about the model, as for a private one. Hugging Face can answer a model that does not exist in the same way.
- `404` with `{ "error": "NoSuchBucket", "message": "The bucket does not exist" }` when the destination bucket is not there.
- `502` when the answer from Hugging Face about the model has no list of files.
- `504` when Hugging Face does not answer the questions before the download within 15 seconds.
- `429` with `{ "error": "RateLimitExceeded", "message": "...", "retryAfter": <seconds> }` when a client exceeds 5 import requests per minute.

**Requirements**:

- HuggingFace token configured (`HF_TOKEN` environment variable or `/api/settings/huggingface`) for private/gated models
- Sufficient storage space
- Valid HuggingFace repository ID

**Progress Tracking**:
Open the returned relative `sseUrl` against `GET /api/transfer/progress/:jobId`.

---

## Upload Progress (SSE)

Real-time upload progress via Server-Sent Events.

**Endpoint**: `GET /api/objects/upload-progress/:encodedKey?bucket=BUCKET&ticket=TICKET`

**Authentication**: One-time ticket (obtained from `/api/auth/sse-ticket`)

**Request**:

```javascript
const eventSource = new EventSource(`/api/objects/upload-progress/${encodedKey}?bucket=${bucket}&ticket=${ticket}`);

eventSource.onmessage = (event) => {
  const data = JSON.parse(event.data);
  // { loaded: 5242880, status: 'uploading' }
  if (data.status !== 'uploading') {
    eventSource.close();
  }
};
```

**Event Format**:

```json
{
  "loaded": 5242880,
  "status": "uploading"
}
```

`loaded` counts the bytes passed to storage in steps of at least 1 MiB, and is 0 in the final event. No total is
sent: take it from the file.

**Status Values**:

- `idle` - Not started
- `queued` - Waiting for slot
- `uploading` - In progress
- `completed` - Upload finished
- `failed` - Upload failed or was aborted
- `unknown` - Nothing to report: no upload under this key started within 60 seconds, its outcome was already
  reported, or the storage did not confirm whether the file was stored

The server ends the stream after `completed`, `failed` or `unknown`. Close the `EventSource` on any of them,
or the browser reconnects. An outcome is kept for 60 seconds.

Name the bucket with `bucket` (the ticket is still for the key, so add it to the `sseUrl`). Without it, the stream
reports whichever upload of this key, to any bucket, reported last.

---

## Abort an Upload

**Endpoint**: `GET /api/objects/abort-upload/:encodedKey?bucket=BUCKET`

Aborts the uploads in progress under this key to this bucket and answers once it knows what became of them. The key is encoded
as for the upload, in either Base64 form.

| Response                     | Meaning                                               |
| ---------------------------- | ----------------------------------------------------- |
| `200` `Upload aborted`       | Nothing was stored                                    |
| `200` `No upload to abort`   | No upload is in progress under this key               |
| `409` `UploadCompleted`      | Too late: the object was stored                       |
| `502` `UploadOutcomeUnknown` | The storage did not say whether the object was stored |

Limits:

- `bucket` is optional. Without it, the uploads of this key to every bucket are aborted.
- Once the server has sent the storage the request that creates the object, it can no longer be stopped. The abort
  then waits for its answer, and the upload request answers as if nothing had happened.
- Closing the upload request's connection aborts it in the same way, without telling you the outcome.
- The abort waits at most 10 seconds. If the storage has not answered the request that creates the object by
  then, it answers `502`, and the object may still be stored later.
- Uploads of one object (bucket and key) are stored one after another. An upload waits at most 30 seconds for an
  earlier one that the storage has not answered, then fails with `503` `EarlierUploadPending` and is not stored.
  Aborting it, or closing its connection, ends the wait at once.

---

## Common Use Cases

### Upload with Progress

```javascript
// 1. Get SSE ticket
const ticketResp = await fetch('/api/auth/sse-ticket', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    resource: encodedKey,
    resourceType: 'upload',
  }),
});
const { ticket } = await ticketResp.json();

// 2. Start upload
const formData = new FormData();
formData.append('file', file);

const uploadPromise = fetch(`/api/objects/upload/my-bucket/${encodedKey}`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
  body: formData,
});

// 3. Track progress
const eventSource = new EventSource(`/api/objects/upload-progress/${encodedKey}?bucket=my-bucket&ticket=${ticket}`);

eventSource.onmessage = (event) => {
  const { loaded, status } = JSON.parse(event.data);
  if (status === 'uploading') {
    console.log(`Upload progress: ${((loaded / file.size) * 100).toFixed(2)}%`);
  } else {
    eventSource.close();
  }
};

await uploadPromise;
```

### Download Large File

```bash
# Stream download to file
key=$(echo -n "models/weights.bin" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/objects/download/my-bucket/$key" \
  -H "Authorization: Bearer $TOKEN" \
  -o weights.bin
```

### Delete Folder Recursively

```bash
# Delete all objects in "old-models/" prefix
prefix=$(echo -n "old-models/" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X DELETE "http://localhost:5000/api/objects/my-bucket/$prefix" \
  -H "Authorization: Bearer $TOKEN"
```

---

## Rate Limiting

**Contains Search**: 5 requests per minute (prevents DoS)

**HuggingFace Import**: 5 requests per minute per client IP (each import pays an outbound fetch plus the O(files × patterns) match)

Exceeding either limit returns `429` with `{ "error": "RateLimitExceeded", "message": "...", "retryAfter": <seconds> }`.

Other object operations are not rate-limited.

---

## Related Endpoints

- **[Buckets API](buckets.md)** - Manage buckets
- **[Transfer API](transfer.md)** - Transfer files between storage
- **[Settings API](settings.md)** - Configure HuggingFace token
