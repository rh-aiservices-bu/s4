# Transfer API

Manage cross-storage file transfers (S3 ↔ Local) with real-time progress tracking.

## Overview

The Transfer API enables efficient file transfers between S3 buckets and local storage with:

- Streaming transfers (no intermediate storage)
- Concurrent file transfers (configurable limit)
- Real-time progress via Server-Sent Events (SSE)
- Conflict detection and resolution
- Cancellation support
- Persisted transfer history (`GET /api/transfer/jobs`, `GET /api/transfer/jobs/:jobId`)

---

## Create Transfer

Initiate a file transfer between storage locations.

**Endpoint**: `POST /api/transfer`

**Authentication**: Required (when enabled)

**Request Body**:

```json
{
  "source": {
    "type": "s3",
    "locationId": "my-bucket",
    "path": "models/"
  },
  "destination": {
    "type": "local",
    "locationId": "local-0",
    "path": "/datasets"
  },
  "items": [
    { "path": "config.json", "type": "file" },
    { "path": "weights/", "type": "directory" }
  ],
  "conflictResolution": "skip"
}
```

**Fields**:

- `source.type` - Storage type: `s3` or `local`
- `source.locationId` - Bucket name or location ID
- `source.path` - Base path (relative paths in items)
- `destination.*` - Same structure as source
- `items` - Array of files/directories to transfer
- `conflictResolution` - How to handle conflicts: `overwrite`, `skip`, or `rename`

**Symbolic links in local storage**:

- In a selected folder, a link to a file inside the storage location is copied as a normal file under the name of the
  link, so a Hugging Face snapshot folder copies as its files. Links to folders, broken links, links that lead back to
  themselves, links that lead outside the location and links whose target cannot be read are not copied. The answer
  then holds `skippedLinks`, for example `{ "folder": 1, "broken": 2 }` (also `loop`, `outside` and `unreadable`).
- A link to a folder inside the location can be selected as a folder.
- At the destination, a link takes its name like a file: `skip` leaves it, `rename` writes next to it, and `overwrite`
  replaces the link itself with the new file, also a broken one. What the link pointed to, which other links may share,
  stays as it is. `overwrite` does not replace a link to a folder, which counts as a folder, or a link that leads
  outside the location, whether or not anything is at the other end: that file fails.
- A file that is its own source, as when a folder is copied onto itself, is left as it is.
- A subfolder that may not be read is left out of the copy with everything in it, and counted in `skippedLinks` as
  `unreadableFolders`.

**Empty folders** are copied between all storage types. S3 keeps an empty folder as an empty `.s3keep` object: copied to
local storage it becomes the folder, not a file, and it never replaces an existing `.s3keep`. A `.s3keep` with content is
copied like any other file. An object `name/` with nothing under it, as some tools make folders, is copied as an empty
folder. A folder of local storage that holds only links that are not copied is not made in local storage.

**What a copy between buckets keeps** besides the content:

- Content type, `Cache-Control`, `Content-Disposition`, `Content-Encoding`, `Content-Language`, `Expires` (rewritten
  in the HTTP date format) and user metadata. The content is stored as it is, not decoded.
- Header and metadata values are sent byte for byte: ASCII, encoded words such as `=?UTF-8?B?...?=`, and raw UTF-8.
  A value that is not valid UTF-8 (for example Latin-1 bytes), holds control characters or white space other than the
  space, or an `Expires` that is no date, cannot be sent: the object is copied without that value, and the log says so
  once for each transfer.
- Tags, if the service and the credentials allow reading and setting them. Each request about tags is tried once,
  for at most 5 seconds. After an answer that tags are not supported, or two that are late or `503`, the rest of the
  transfer is copied without tags. A copy never fails for its tags; the log says once that some were not copied.
  **Delete Added Files** removes the files and `.s3keep` objects that a job added, not the folders that it made in local
  storage.

**Errors**: a request about local storage that is refused is answered `400`, `403`, `404` or `409`, with the reason as
`error`.

**Request**:

```bash
curl -X POST http://localhost:5000/api/transfer \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "source": {
      "type": "s3",
      "locationId": "my-bucket",
      "path": "models/"
    },
    "destination": {
      "type": "local",
      "locationId": "local-0",
      "path": "/backup"
    },
    "items": [
      { "path": "config.json", "type": "file" }
    ],
    "conflictResolution": "skip"
  }'
```

**Response** (200 OK):

```json
{
  "jobId": "transfer-abc123",
  "status": "pending",
  "filesQueued": 15,
  "estimatedBytes": 1048576000
}
```

---

## Transfer Progress (SSE)

Monitor transfer progress in real-time via Server-Sent Events.

**Endpoint**: `GET /api/transfer/progress/:jobId?ticket=TICKET`

**Authentication**: One-time ticket (obtained from `/api/auth/sse-ticket`)

**URL Parameters**:

- `jobId` - Transfer job ID

**Query Parameters**:

- `ticket` - One-time SSE authentication ticket

**Example**:

```javascript
// 1. Get SSE ticket
const ticketResp = await fetch('/api/auth/sse-ticket', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    resource: jobId,
    resourceType: 'transfer',
  }),
});
const { ticket } = await ticketResp.json();

// 2. Create EventSource
const eventSource = new EventSource(`/api/transfer/progress/${jobId}?ticket=${ticket}`);

eventSource.onmessage = (event) => {
  const data = JSON.parse(event.data);
  console.log(data);
};
```

**Event Format**:

```json
{
  "type": "progress",
  "job": {
    "id": "transfer-abc123",
    "status": "in_progress",
    "filesCompleted": 5,
    "totalFiles": 10,
    "bytesTransferred": 524288000,
    "totalBytes": 1048576000,
    "startTime": 1642234567890,
    "errors": []
  },
  "currentFile": {
    "path": "models/weights.bin",
    "loaded": 262144000,
    "total": 524288000,
    "status": "transferring"
  }
}
```

**Status Values**:

- `pending` - Queued, not started
- `in_progress` - Actively transferring
- `completed` - All files transferred
- `cancelled` - Transfer cancelled by user
- `failed` - Transfer failed with errors

**Event Types**:

- `progress` - Transfer progress update
- `complete` - Transfer finished
- `error` - Error occurred
- `cancelled` - Transfer was cancelled

---

## List Transfer History

List recorded transfer jobs, newest first.

**Endpoint**: `GET /api/transfer/jobs`

**Authentication**: Required (when enabled)

History covers queue-backed jobs only (`huggingface` imports and `cross-storage` copies); browser uploads and downloads are not jobs and never appear here.

**Query Parameters**:

| Parameter | Type    | Default | Description                                                      |
| --------- | ------- | ------- | ---------------------------------------------------------------- |
| `limit`   | integer | `20`    | Page size, 1–100                                                 |
| `offset`  | integer | `0`     | Records to skip, `0` or greater                                  |
| `type`    | string  | -       | Filter by `huggingface` or `cross-storage` (any transfer type)   |
| `status`  | string  | -       | Filter by `queued`, `active`, `completed`, `failed`, `cancelled` |

Running jobs still in the queue are merged in with their current status; when a job exists both in the history file and in the queue, the live entry wins and the job is listed once.

**Response** (200 OK):

```json
{
  "jobs": [
    {
      "jobId": "transfer-1766000000000-3",
      "type": "huggingface",
      "status": "failed",
      "metadata": {
        "modelId": "meta-llama/Llama-2-7b-hf",
        "destinationType": "s3",
        "destination": "models",
        "path": "llama-2",
        "include": ["*.safetensors"],
        "exclude": [],
        "totalFiles": 40,
        "selectedFiles": 12,
        "userId": "admin"
      },
      "progress": {
        "totalFiles": 12,
        "completedFiles": 10,
        "failedFiles": 2,
        "totalBytes": 0,
        "loadedBytes": 0,
        "percentage": 0
      },
      "createdAt": "2026-12-16T10:00:00.000Z",
      "startedAt": "2026-12-16T10:00:01.000Z",
      "completedAt": "2026-12-16T10:04:12.000Z",
      "error": "2 of 12 files failed"
    }
  ],
  "total": 1
}
```

For a copy (`type` `cross-storage`), `metadata` holds `sourceType`, `source`, `sourcePath`, `destinationType`,
`destination` and `path`. Jobs recorded by earlier versions have none of these.

In the progress events, a file that was left as it was because the destination had it already has `"skipped": true`.
`progress.skippedFiles` counts them (they are part of `completedFiles`); it is left out when there are none, and in
records made by earlier versions.

`total` is the number of matching records before pagination. `metadata`, `startedAt`, `completedAt` and `error` are omitted when absent. All timestamps are ISO 8601 strings.

**Response** (400 Bad Request):

```json
{
  "error": "Bad Request",
  "message": "limit must be an integer between 1 and 100"
}
```

## Get Transfer History Entry

Get one transfer history entry, including the files that failed.

**Endpoint**: `GET /api/transfer/jobs/:jobId`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `jobId` - Transfer job ID

The response carries the same fields as the list entry plus `files`, which is always present (`[]` when the record has no file errors):

```json
{
  "jobId": "transfer-1766000000000-3",
  "type": "huggingface",
  "status": "failed",
  "metadata": { "modelId": "meta-llama/Llama-2-7b-hf", "userId": "admin" },
  "progress": {
    "totalFiles": 12,
    "completedFiles": 10,
    "failedFiles": 2,
    "totalBytes": 0,
    "loadedBytes": 0,
    "percentage": 0
  },
  "createdAt": "2026-12-16T10:00:00.000Z",
  "startedAt": "2026-12-16T10:00:01.000Z",
  "completedAt": "2026-12-16T10:04:12.000Z",
  "error": "2 of 12 files failed",
  "files": [
    {
      "sourcePath": "https://huggingface.co/meta-llama/Llama-2-7b-hf/resolve/main/model-00001-of-00002.safetensors",
      "destinationPath": "s3:models/llama-2/model-00001-of-00002.safetensors",
      "size": 4997254656,
      "error": "Permission denied"
    }
  ]
}
```

A job still in the queue is answered from the queue with its live status.

**Response** (404 Not Found):

```json
{
  "error": "Job not found"
}
```

### History Storage and Retention

Records are written to `/var/lib/ceph/radosgw/db/transfers.json` on the data volume. A job is written once when it is queued and once when it reaches a terminal status (`completed`, `failed`, `cancelled`); intermediate progress is not persisted. A job interrupted by a restart (still `queued` or `active` when the backend stopped) is recorded as `failed` with the error `Interrupted by a restart before completion`.

| Variable                        | Default                                   | Description                                       |
| ------------------------------- | ----------------------------------------- | ------------------------------------------------- |
| `TRANSFER_HISTORY_PATH`         | `/var/lib/ceph/radosgw/db/transfers.json` | Full path of the history file                     |
| `TRANSFER_HISTORY_MAX_RECORDS`  | `100`                                     | Newest records kept; pruning runs on every write  |
| `TRANSFER_HISTORY_MAX_AGE_DAYS` | `30`                                      | Records older than this are pruned on every write |

Only failed files are stored per record (at most 200), so one large failed import cannot bloat the file.

Degradations are deliberate: a missing, unreadable or corrupt history file yields an empty history; an unwritable file logs one warning per process and leaves history silently unavailable. History is per-process state on a shared volume, not a replicated database — with several backend replicas the file is last-writer-wins.

---

## Cancel Transfer

Cancel a queued or running transfer.

**Endpoint**: `DELETE /api/transfer/:jobId`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `jobId` - Transfer job ID

**Request**:

```bash
curl -X DELETE http://localhost:5000/api/transfer/transfer-abc123 \
  -H "Authorization: Bearer $TOKEN"
```

**Response** (200 OK):

```json
{ "cancelled": true, "stopped": true }
```

`cancelled` is `false`, and `stopped` is left out, if there is no such job or it has already ended (completed, failed
or cancelled). An ended job is not changed, and a completed or failed one cannot be cleaned up.

**Notes**:

- Files in progress are stopped and files not started are not transferred. A file in progress leaves no partial
  object or file, and what had its name before stays. An S3 upload that had already received the whole content can
  still complete.
- The answer is sent once the running transfers have stopped, or after 10 seconds. `stopped: false` means that some
  are still stopping and their files can still arrive. `GET /api/transfer/:jobId` shows `stopped` too.
- Does not roll back files already transferred
- Job status becomes `cancelled`

---

## Clean Up Transfer

Delete the files that a cancelled job (a transfer or a Hugging Face import) **added**.

**Endpoint**: `POST /api/transfer/:jobId/cleanup`

**Authentication**: Required (when enabled)

**URL Parameters**:

- `jobId` - ID of a cancelled job

**Request**:

```bash
curl -X POST http://localhost:5000/api/transfer/transfer-abc123/cleanup \
  -H "Authorization: Bearer $TOKEN"
```

**Response** (200 OK):

```json
{ "message": "Cleanup completed", "filesDeleted": 3, "filesKept": 1 }
```

What is deleted:

| File of the job                                      | Cleanup                                   |
| ---------------------------------------------------- | ----------------------------------------- |
| Written under a name that was free                   | Deleted                                   |
| Written under a new name (`rename`)                  | The new copy is deleted, not the original |
| Skipped (`skip`), failed, stopped or not started     | Nothing to delete; existing files stay    |
| Replaced an existing file (`overwrite`, and imports) | **Kept**, and counted in `filesKept`      |
| Changed or replaced by someone else since the job    | **Kept**, and counted in `filesKept`      |

A replaced file is kept because its old content cannot be restored: deleting it would leave nothing under that name.
Delete it yourself if you do not want the new content.

To see whether a file has changed, S4 compares the ETag and modification time of an object, or the size,
modification time and inode of a local file. Someone writing the same content to an object within the same second
cannot be told apart. For a bucket, whether a name was free is looked up when the job starts on that file: if
someone else creates an object of that name while the job is uploading it, the job overwrites it and counts its own
as added. If the S3 credentials may not read objects, S4 cannot tell which names were free: every object counts as
replaced, and cleanup deletes none.

**Local destinations**: a file is written to a hidden temporary file next to it and renamed when complete.
Overwriting therefore needs free space for the whole new file; without it the file fails and the old one stays. A
directory or a read-only file as destination is refused before the download. A restart of the server during a job can
leave `.s4-upload-<uuid>.tmp` files, which listings hide ([as for uploads](local.md#upload-file)).

Directories that the job created are left in place.

`GET /api/transfer/:jobId` shows beforehand what was written: each such file has `writtenPath` and `cleanup`
(`delete` or `keep`).

**Errors**:

- `400` - the job is not cancelled
- `404` - no such job. What a job wrote is only held in memory, so after a restart of the server its files cannot be
  cleaned up; nothing is deleted
- `409` - transfers of the job are still stopping (after waiting 10 seconds), try again
- `207` - some files could not be deleted (listed in `errors`); call again to retry them

---

## Check Conflicts

Check for file conflicts before starting a transfer.

**Endpoint**: `POST /api/transfer/check-conflicts`

**Authentication**: Required (when enabled)

**Request Body**:

```json
{
  "source": {
    "type": "s3",
    "locationId": "my-bucket",
    "path": "models/"
  },
  "destination": {
    "type": "local",
    "locationId": "local-0",
    "path": "/datasets"
  },
  "items": [
    { "path": "config.json", "type": "file" },
    { "path": "weights/", "type": "directory" }
  ]
}
```

**Request**:

```bash
curl -X POST http://localhost:5000/api/transfer/check-conflicts \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type": application/json" \
  -d '{
    "source": {"type": "s3", "locationId": "my-bucket", "path": "models/"},
    "destination": {"type": "local", "locationId": "local-0", "path": "/backup"},
    "items": [{"path": "config.json", "type": "file"}]
  }'
```

**Response** (200 OK):

```json
{
  "conflicts": ["models/config.json", "models/weights.bin"],
  "nonConflicting": ["models/tokenizer.json"],
  "warning": {
    "type": "large_folder",
    "fileCount": 1500,
    "totalSize": 15000000000,
    "message": "This folder contains 1500 files (14 GB). Transfer may take significant time."
  }
}
```

**Fields**:

- `conflicts` - Files that exist in both source and destination
- `nonConflicting` - Files only in source (no conflicts)
- `warning` - Optional warning for large transfers (>1000 files or >10GB)
- `skippedLinks` - Optional: links in the selected folders that will not be copied, by reason, and the number of
  `unreadableFolders`

**Errors** about local storage are answered as by the local storage routes, with `error` and `message`: `400`
`Bad Request`, `403` `Forbidden` (outside the location) or `Permission Denied`, `404` `Not Found`.

---

## Transfer Workflows

### Complete Transfer with Progress

```javascript
// 1. Create transfer
const createResp = await fetch('/api/transfer', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify(transferRequest),
});
const { jobId } = await createResp.json();

// 2. Get SSE ticket
const ticketResp = await fetch('/api/auth/sse-ticket', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    resource: jobId,
    resourceType: 'transfer',
  }),
});
const { ticket } = await ticketResp.json();

// 3. Track progress
const eventSource = new EventSource(`/api/transfer/progress/${jobId}?ticket=${ticket}`);

eventSource.onmessage = (event) => {
  const data = JSON.parse(event.data);

  if (data.type === 'complete') {
    console.log('Transfer completed!');
    eventSource.close();
  } else if (data.type === 'progress') {
    const percent = ((data.job.bytesTransferred / data.job.totalBytes) * 100).toFixed(2);
    console.log(`Progress: ${percent}%`);
  }
};

eventSource.onerror = () => {
  console.error('Connection lost');
  eventSource.close();
};
```

### Check Conflicts Before Transfer

```bash
# 1. Check for conflicts
conflicts_response=$(curl -s -X POST http://localhost:5000/api/transfer/check-conflicts \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$transfer_request")

conflicts=$(echo "$conflicts_response" | jq -r '.conflicts | length')

# 2. Decide conflict resolution
if [ "$conflicts" -gt 0 ]; then
  echo "Found $conflicts conflicts. Choose resolution: skip, overwrite, or rename"
  # Update transfer request with chosen resolution
fi

# 3. Start transfer
curl -X POST http://localhost:5000/api/transfer \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$transfer_request"
```

### Cancel Long-Running Transfer

```bash
# Cancel transfer
curl -X DELETE http://localhost:5000/api/transfer/transfer-abc123 \
  -H "Authorization: Bearer $TOKEN"

# Clean up after confirmation
curl -X POST http://localhost:5000/api/transfer/transfer-abc123/cleanup \
  -H "Authorization: Bearer $TOKEN"
```

---

## Concurrency Control

**Default**: 2 concurrent file transfers

**Configure**: Via `/api/settings/max-concurrent-transfers`

```bash
# Update concurrency limit
curl -X PUT http://localhost:5000/api/settings/max-concurrent-transfers \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maxConcurrentTransfers": 4}'
```

---

## Error Handling

**Transfer Errors**:

- Partial failures reported in job status
- Individual file errors in `job.errors` array
- Transfer continues for remaining files

**Error Response Format**:

```json
{
  "job": {
    "errors": [
      {
        "file": "models/missing.bin",
        "error": "NoSuchKey",
        "message": "The specified key does not exist"
      }
    ]
  }
}
```

---

## Related Endpoints

- **[Objects API](objects.md)** - S3 object operations
- **[Local Storage API](local.md)** - Local file operations
- **[Settings API](settings.md)** - Configure concurrency
