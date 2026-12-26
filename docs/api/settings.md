# Settings API

Configure S4 runtime settings: S3 connection, HuggingFace integration, proxy, and performance tuning.

## S3 Settings

### Get S3 Configuration

**GET /api/settings/s3**

```bash
curl http://localhost:5000/api/settings/s3 \
  -H "Authorization: Bearer $TOKEN"
```

**Response**:

```json
{
  "settings": {
    "accessKeyId": "s4admin",
    "secretAccessKey": "***REDACTED***",
    "region": "us-east-1",
    "endpoint": "http://localhost:7480",
    "defaultBucket": "my-bucket"
  }
}
```

`secretAccessKey` in this response is **always** the placeholder `***REDACTED***` when a
secret is configured (and an empty string when none is). The real secret is never returned,
so this payload is safe to send back unchanged.

### Update S3 Configuration

**PUT /api/settings/s3**

```bash
curl -X PUT http://localhost:5000/api/settings/s3 \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "accessKeyId": "newkey",
    "secretAccessKey": "newsecret",
    "region": "us-west-2",
    "endpoint": "https://s3.amazonaws.com",
    "defaultBucket": "data"
  }'
```

`secretAccessKey` is still required, but sending `"***REDACTED***"` (the value returned by
`GET /api/settings/s3`) keeps the currently configured secret instead of storing the
placeholder. The placeholder is the only accepted alias for "leave the secret unchanged";
any other value is stored as the new secret.

If no secret is configured (runtime settings are [ephemeral](../deployment/configuration.md)
and reset to the environment defaults on restart), the placeholder cannot be resolved and the
request fails with `400`:

```json
{
  "error": "InvalidSecretAccessKey",
  "message": "No secret is configured; provide a real secretAccessKey instead of the redaction placeholder"
}
```

### Test S3 Connection

**POST /api/settings/test-s3**

```bash
curl -X POST http://localhost:5000/api/settings/test-s3 \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "accessKeyId": "testkey",
    "secretAccessKey": "testsecret",
    "region": "us-east-1",
    "endpoint": "http://localhost:7480"
  }'
```

`secretAccessKey` accepts the same `"***REDACTED***"` placeholder: the connection is tested
with the currently configured secret rather than the literal placeholder. As with the update
endpoint, the placeholder fails with `400 InvalidSecretAccessKey` when no secret is configured.

A refusal by the tested server is answered `502` when its status was `401`, `403` or `407`, so that it cannot be taken
for a refusal by S4. No answer within 15 seconds is `504 ConnectionTimeout`.

---

## HuggingFace Settings

### Get HuggingFace Token

**GET /api/settings/huggingface**

```bash
curl http://localhost:5000/api/settings/huggingface \
  -H "Authorization: Bearer $TOKEN"
```

**Response**:

```json
{
  "settings": {
    "hfToken": "***REDACTED***"
  }
}
```

`hfToken` is the placeholder `***REDACTED***` when a token is saved, and an empty string
when none is. The token itself is never returned.

### Update HuggingFace Token

**PUT /api/settings/huggingface**

```bash
curl -X PUT http://localhost:5000/api/settings/huggingface \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hfToken": "hf_..."}'
```

Sending `"***REDACTED***"` keeps the saved token, and an empty string removes it. If no token
is saved, the placeholder fails with `400`:

```json
{
  "error": "InvalidHfToken",
  "message": "No token is configured; provide a real hfToken instead of the redaction placeholder"
}
```

### Test HuggingFace Connection

**POST /api/settings/test-huggingface**

```bash
curl -X POST http://localhost:5000/api/settings/test-huggingface \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hfToken": "hf_..."}'
```

`"***REDACTED***"` tests the saved token, with the same `400 InvalidHfToken` when none is saved.

No answer within 15 seconds is `504 ConnectionTimeout`.

---

## Disclaimer Settings

Manage application disclaimer acceptance status (internal metadata).

### Get Disclaimer Status

Returns current disclaimer acceptance status.

```bash
GET /api/settings/disclaimer
```

**Authentication**: Required when auth enabled

**Response**:

```json
{
  "disclaimer": {
    "status": "accepted"
  }
}
```

**Example**:

```bash
curl http://localhost:5000/api/settings/disclaimer \
  -H "Authorization: Bearer $TOKEN"
```

### Update Disclaimer Status

Update disclaimer acceptance status.

```bash
PUT /api/settings/disclaimer
Content-Type: application/json

{
  "status": "accepted"
}
```

**Authentication**: Required when auth enabled

**Response**:

```json
{
  "message": "Disclaimer status updated"
}
```

**Example**:

```bash
curl -X PUT http://localhost:5000/api/settings/disclaimer \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"accepted"}'
```

**Storage Location**: `/opt/app-root/src/.local/share/s4/config` (ephemeral, resets without PVC)

**Status Values**: `"accepted"` (current implementation accepts any string value)

---

## Proxy Settings

### Get Proxy Configuration

**GET /api/settings/proxy**

```json
{
  "settings": {
    "httpProxy": "http://proxy.example.com:8080",
    "httpsProxy": "http://alice:***REDACTED***@proxy.example.com:3128"
  }
}
```

Credentials in a saved proxy URL are never returned:

| Saved value | Returned value |
| --- | --- |
| `http://proxy:8080` or `proxy:8080` (no credentials) | unchanged |
| `http://alice:s3cret@proxy:8080` | `http://alice:***REDACTED***@proxy:8080` |
| `http://token@proxy:8080` (user name only, may be a token) | `http://***REDACTED***@proxy:8080` |
| anything that cannot be split reliably, such as `alice:s3cret@proxy:8080` or an unencoded `/`, `?` or `#` in a password | `***REDACTED***` |

A user name stays visible when a password is present. A token used as the user name, as in
`http://token:x-oauth-basic@proxy:8080`, is therefore shown.

The rest of the URL is returned exactly as saved, including percent-encoding. Only the user
info is masked, so do not put secrets in a path or query string.

### Update Proxy Configuration

**PUT /api/settings/proxy**

```bash
curl -X PUT http://localhost:5000/api/settings/proxy \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "httpProxy": "http://proxy.example.com:8080",
    "httpsProxy": "https://proxy.example.com:8443"
  }'
```

A value returned by `GET /api/settings/proxy` can be sent back unchanged: the saved secret is
put back in place of `***REDACTED***`. This happens only when the scheme, user name, host and
port are exactly those of the saved URL, and `httpProxy` and `httpsProxy` are each compared
with their own saved value. A field that is just `***REDACTED***` keeps that field's whole
saved value. Any other use of the placeholder fails with `400`, and nothing is changed; send
the password again:

```json
{
  "error": "InvalidProxyCredentials",
  "message": "HTTP proxy: enter the password again. The saved password is only kept while the scheme, user name, host and port stay the same."
}
```

An empty string removes a proxy.

### Test Proxy Connection

**POST /api/settings/test-proxy**

```bash
curl -X POST http://localhost:5000/api/settings/test-proxy \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "httpProxy": "http://proxy:8080",
    "httpsProxy": "https://proxy:8443",
    "testUrl": "https://s3.amazonaws.com"
  }'
```

`httpProxy` and `httpsProxy` accept `***REDACTED***` under the same rules as the update
endpoint. A `testUrl` that is not a valid URL fails with `400 InvalidTestUrl`.

If a proxy is given for the protocol of `testUrl`, but the URL is
[reached without a proxy](../deployment/configuration.md#hosts-reached-without-a-proxy) (a loopback
address, or listed in `NO_PROXY`), no request is sent and the test fails with `400 ProxyNotUsed`.

Without a proxy for the protocol of `testUrl` the test fails with `400 ProxyNotSet`.

A test URL that answers with an error status is answered `502`, with that status in `message`; a proxy that refuses the
user name or password is `502 ProxyAuthenticationFailed`, and no answer within 15 seconds is `504 ConnectionTimeout`.

---

## Performance Settings

### Max Concurrent Transfers

**GET /api/settings/max-concurrent-transfers**

**PUT /api/settings/max-concurrent-transfers**

```bash
curl -X PUT http://localhost:5000/api/settings/max-concurrent-transfers \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maxConcurrentTransfers": 4}'
```

### Max Files Per Page

**GET /api/settings/max-files-per-page**

**PUT /api/settings/max-files-per-page**

```bash
curl -X PUT http://localhost:5000/api/settings/max-files-per-page \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maxFilesPerPage": 1000}'
```
