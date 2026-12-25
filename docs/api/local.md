# Local Storage API

Manage files in local filesystem storage locations.

## List Storage Locations

**GET /api/local/locations**

```bash
curl http://localhost:5000/api/local/locations \
  -H "Authorization: Bearer $TOKEN"
```

**Response**:

```json
{
  "locations": [
    {
      "id": "local-0",
      "name": "Local Storage",
      "path": "/opt/app-root/src/data",
      "type": "local",
      "available": true
    }
  ]
}
```

---

## List Files

**GET /api/local/files/:locationId/_encodedPath_**

```bash
# List root
curl "http://localhost:5000/api/local/files/local-0/" \
  -H "Authorization: Bearer $TOKEN"

# List subdirectory (Base64-encoded)
path=$(echo -n "datasets/training" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/local/files/local-0/$path" \
  -H "Authorization: Bearer $TOKEN"
```

**Response**:

```json
{
  "files": [
    {
      "name": "data.csv",
      "path": "datasets/data.csv",
      "size": 1024,
      "type": "file",
      "lastModified": "2024-01-15T10:30:00.000Z"
    }
  ],
  "directories": [
    {
      "name": "models",
      "path": "datasets/models",
      "type": "directory"
    }
  ]
}
```

---

## Upload File

**POST /api/local/files/:locationId/_encodedPath_**

```bash
path=$(echo -n "datasets/new-file.csv" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X POST "http://localhost:5000/api/local/files/local-0/$path" \
  -H "Authorization: Bearer $TOKEN" \
  -F "file=@data.csv"
```

A request stores one file: the first one. Any further file in the same request is read and discarded, so send one
request per file.

**Error Responses**:

- `409 Conflict` - A file with this name already exists
- `413 Payload Too Large` - The file is larger than `MAX_FILE_SIZE_GB` (default: 20), or the location's
  [upload quota](../deployment/configuration.md#local-storage-configuration) is exceeded
- `429 Too Many Requests` - More than 1000 uploads a minute from one address. Send the file again after `retryAfter`
  seconds
- `507 Insufficient Storage` - The disk is full

The file is written to a hidden temporary file (`.s4-upload-<uuid>.tmp`) in the destination directory and gets its
name only once it is complete, so a failed upload leaves no file behind. Parent folders created for it remain. If the
server is stopped during an upload, the temporary file stays on disk and can be removed.

---

## Download File

**GET /api/local/download/:locationId/_encodedPath_**

```bash
path=$(echo -n "datasets/data.csv" | base64 | tr '+/' '-_' | tr -d '=\n')
curl "http://localhost:5000/api/local/download/local-0/$path" \
  -H "Authorization: Bearer $TOKEN" \
  -o downloaded.csv
```

---

## Delete File or Directory

**DELETE /api/local/files/:locationId/_encodedPath_**

```bash
path=$(echo -n "old-data/" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X DELETE "http://localhost:5000/api/local/files/local-0/$path" \
  -H "Authorization: Bearer $TOKEN"
```

A folder is deleted with everything in it. A folder that is, or contains, another configured storage location is
refused with `400 Bad Request`, as is a storage location itself.

---

## Create Directory

**POST /api/local/directories/:locationId/_encodedPath_**

A folder that exists counts as created. Add `?exclusive=true` to get `409` with
`"error": "FolderExists"` instead when a file or folder already has the name.

```bash
path=$(echo -n "new-folder" | base64 | tr '+/' '-_' | tr -d '=\n')
curl -X POST "http://localhost:5000/api/local/directories/local-0/$path" \
  -H "Authorization: Bearer $TOKEN"
```
