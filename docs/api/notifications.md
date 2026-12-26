# Notifications API

S4 sends an HTTP POST to a webhook when objects in a bucket are created or removed. It uses the native bucket notifications of its storage engine (Ceph RGW), so you can configure them in three places that share one configuration:

- the S4 web UI (see the [User Guide](../user-guide/README.md#bucket-notifications))
- standard S3 tools, such as the AWS CLI, against the S3 API on port 7480
- the S4 REST API on port 5000, described [below](#s4-rest-api)

Upgrading from 0.4.x or 0.5.0? Read [Upgrading to native notifications](../operations/migration-notifications.md) first: the payload, the delivery behavior and the API have changed.

Notifications need the built-in storage engine. See [External S3 servers](#external-s3-servers).

## Set Up with the AWS CLI

A notification needs a **topic**, which holds the webhook URL, and a **rule** on the bucket, which says which events go to that topic.

```bash
export AWS_ACCESS_KEY_ID=s4admin
export AWS_SECRET_ACCESS_KEY=s4secret
export AWS_DEFAULT_REGION=us-east-1
export AWS_ENDPOINT_URL=http://localhost:7480

aws s3 mb s3://photos

# 1. Create a topic for the webhook
aws sns create-topic --name photo-events \
  --attributes '{"push-endpoint":"http://webhook.example.com:8000/events"}'
```

```json
{
  "TopicArn": "arn:aws:sns:default::photo-events"
}
```

```bash
# 2. Add a rule to the bucket
cat > notification.json <<'EOF'
{
  "TopicConfigurations": [
    {
      "Id": "new-photos",
      "TopicArn": "arn:aws:sns:default::photo-events",
      "Events": ["s3:ObjectCreated:*", "s3:ObjectRemoved:*"],
      "Filter": {
        "Key": {
          "FilterRules": [
            { "Name": "prefix", "Value": "incoming/" },
            { "Name": "suffix", "Value": ".jpg" }
          ]
        }
      }
    }
  ]
}
EOF
aws s3api put-bucket-notification-configuration --bucket photos \
  --notification-configuration file://notification.json

# 3. Check it, then trigger it
aws s3api get-bucket-notification-configuration --bucket photos
printf 'hello' > cat.jpg
aws s3 cp cat.jpg s3://photos/incoming/cat.jpg   # sends s3:ObjectCreated:Put
aws s3 rm s3://photos/incoming/cat.jpg           # sends s3:ObjectRemoved:Delete
```

The S3 endpoint (`AWS_ENDPOINT_URL`) is where your client reaches S4. The webhook URL is used by S4 itself, so it must be reachable **from the S4 container**: `localhost` there means the container, not your machine.

Older AWS CLI versions ignore `AWS_ENDPOINT_URL`; pass `--endpoint-url http://localhost:7480` to each command instead.

### Change and Remove Rules

`put-bucket-notification-configuration` **merges** with what is stored. This differs from AWS, where it replaces:

- A rule with the same `Id` and topic is overwritten.
- Rules that are not in the request stay, and keep firing.
- The same `Id` with another topic adds a second rule.

To replace everything, clear first:

```bash
aws s3api put-bucket-notification-configuration --bucket photos \
  --notification-configuration '{}'
```

The AWS CLI cannot remove a single rule. Use the web UI, the [S4 REST API](#delete-a-rule), or this Ceph extension of the S3 API (needs curl 7.75 or later):

```bash
curl -X DELETE "http://localhost:7480/photos?notification=new-photos" \
  --aws-sigv4 "aws:amz:us-east-1:s3" -u s4admin:s4secret \
  -H "x-amz-content-sha256: UNSIGNED-PAYLOAD"
```

> **Warning**: with an empty ID (`?notification=`) this removes **every** rule of the bucket. Check that a variable holding the ID is set before using it.

## What the Webhook Receives

A `POST` with `Content-Type: application/json`. This is the body S4 sent for the upload in the example above (formatted here):

```json
{
  "Records": [
    {
      "eventVersion": "2.2",
      "eventSource": "ceph:s3",
      "awsRegion": "",
      "eventTime": "0.000000",
      "eventName": "s3:ObjectCreated:Put",
      "userIdentity": { "principalId": "s4admin" },
      "requestParameters": { "sourceIPAddress": "" },
      "responseElements": { "x-amz-request-id": "", "x-amz-id-2": "" },
      "s3": {
        "s3SchemaVersion": "1.0",
        "configurationId": "new-photos",
        "bucket": {
          "name": "photos",
          "ownerIdentity": { "principalId": "s4admin" },
          "arn": "",
          "id": "photos.d91v6VDSXRSfoei"
        },
        "object": {
          "key": "incoming/cat.jpg",
          "size": 5,
          "eTag": "5d41402abc4b2a76b9719d911017c592",
          "versionId": "",
          "sequencer": "",
          "metadata": [],
          "tags": []
        }
      },
      "eventId": "",
      "opaqueData": ""
    }
  ]
}
```

It looks like an AWS S3 event, with these differences:

- **`eventTime` is not reliable.** It is `"0.000000"` for single uploads and copies. Multipart completions and removals carry a timestamp. Record the time of receipt if you need one.
- **`key` is not URL-encoded**, unlike on AWS. The key `a dir/ünï +&.txt` arrives exactly like that. Do not URL-decode it: a `+` would turn into a space.
- `eventSource` is `ceph:s3`.
- `awsRegion`, `sequencer`, `eventId`, the request and response fields and the bucket `arn` are empty.
- `configurationId` is the ID of the rule that matched.
- For a removal, `size` and `eTag` are those of the removed object. Deleting an object that does not exist also raises `s3:ObjectRemoved:Delete`, with `size` `0` and an empty `eTag`.

### Events

| Event                                      | Sent when                                                |
| ------------------------------------------ | -------------------------------------------------------- |
| `s3:ObjectCreated:Put`                     | An object is uploaded in one request                     |
| `s3:ObjectCreated:Copy`                    | An object is copied                                      |
| `s3:ObjectCreated:CompleteMultipartUpload` | A multipart upload is completed (large files)            |
| `s3:ObjectRemoved:Delete`                  | An object is deleted, one request or bulk                |
| `s3:ObjectRemoved:DeleteMarkerCreated`     | An object is deleted in a versioned bucket               |
| `s3:TestEvent`                             | The endpoint test of S4 (not sent by the storage engine) |

A rule takes single events or the wildcards `s3:ObjectCreated:*` and `s3:ObjectRemoved:*`. To catch all uploads, use the wildcard: tools switch to multipart for large files, which does not raise `Put`.

### Filters

A rule can have a `prefix` and a `suffix` filter on the object key. An object must match both.

## Delivery

- **Uploads and deletes wait for the webhook.** The S3 request completes only after the webhook has answered, so a webhook that takes 4 seconds adds 4 seconds to every matching write, including those made in the web UI and by transfers. Answer at once and do the work afterwards. The waits add up over all rules that match, and over every object of a bulk delete.
- A webhook that accepts the connection but never answers holds the write for about **5 minutes** (measured: 300 seconds). Many S3 clients give up sooner and retry, which can send the event again.
- **There are no retries.** If the endpoint refuses the connection, answers with an error status or a redirect, or has a certificate that is not accepted, the write still succeeds and the event is lost. Redirects are not followed.
- The only trace of a failed delivery is in the container log:

  ```text
  ... s3:put_obj ERROR: notification endpoint send failed: http://webhook.example.com:8000/events ret=-2200
  ```

  This line contains the **full webhook URL**. A token in its path or query ends up in the log.

- Only changes made through the S3 API (which includes the web UI and transfers) raise events. Files changed directly on the data volume do not.

## Endpoints, Certificates and Proxies

Endpoints must be `http://` or `https://` URLs:

- The supported maximum is 512 bytes, also for topics created with other tools. It is counted after percent-encoding (UTF-8), so a space or a non-ASCII character counts as several bytes.
- **No user name or password** in the URL (`https://user:password@host/` is refused). To authenticate the sender, put a secret token in the path, and keep in mind that it appears in the container log when a delivery fails, and that anyone with the S3 credentials can read it.
- **No IPv6 literal** addresses (`http://[::1]/`). Use a host name.

### Certificates

`https://` certificates are verified against the system CA bundle of the S4 container.

To skip verification for one rule, turn off **Verify certificate** in the UI, or create the topic with `verify-ssl`:

```bash
aws sns create-topic --name self-signed-events \
  --attributes '{"push-endpoint":"https://webhook.example.com:8443/events","verify-ssl":"false"}'
```

Without verification, anyone who can intercept the connection can read or change the events.

### Private CA

Better than turning verification off: add your CA certificate to the system bundle, `/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem`, by mounting an extended copy over it.

```bash
# Copy the bundle from the container and append your CA
podman cp s4:/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem s4-ca-bundle.pem
chmod u+w s4-ca-bundle.pem   # the copy is read-only
cat my-ca.crt >> s4-ca-bundle.pem

# Then recreate the container with this added to your usual `run` options:
#   -v "$PWD/s4-ca-bundle.pem:/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem:ro,Z"
```

With the Helm chart, put the file in a ConfigMap (`kubectl create configmap s4-ca-bundle -n s4 --from-file=tls-ca-bundle.pem=s4-ca-bundle.pem`) and mount it:

```yaml
extraVolumes:
  - name: ca-bundle
    configMap:
      name: s4-ca-bundle
extraVolumeMounts:
  - name: ca-bundle
    mountPath: /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem
    subPath: tls-ca-bundle.pem
    readOnly: true
```

The mounted copy replaces the bundle of the image, so build it again after upgrading S4.

### Proxies

The storage engine reads the proxy variables of the container: `HTTPS_PROXY` applies to `https://` webhooks and the lowercase `http_proxy` to `http://` ones (uppercase `HTTP_PROXY` is ignored). `ALL_PROXY` applies to both. List hosts that must be reached directly in `NO_PROXY`. These are the variables the container was started with; proxy settings changed in the web UI do not reach the storage engine.

The storage engine reads `NO_PROXY` by the rules of libcurl (`no_proxy` wins if both are set), which differ from [those of the web server](../deployment/configuration.md#hosts-reached-without-a-proxy):

- `localhost` and other loopback URLs go through the proxy unless they are listed, each name or address as written in the webhook URL.
- A host name entry also covers its subdomains, with or without a leading dot. `*.example.com` and entries with a port match nothing.
- `*` stands for every host only if it is the whole value.
- Separate entries with commas. A space without a comma ends the list.

The endpoint test of the web UI takes the same route as a delivery: it reads these variables by these rules, not those of the web server.

## Using the CLI and the UI Together

Both work on the same rules, and the UI shows each rule's ID and topic ARN.

- **Topics hold the URL.** S4 creates its own topics, named `s4-` followed by a hash of the URL and the certificate setting. It never changes your topics. If someone changed an `s4-` topic, S4 leaves it and uses the same name with `-2` to `-5`. S4 does not delete topics.
- **A rule keeps a copy of its topic's settings.** Changing a topic does not change where existing rules deliver until you `put` those rules again. Until then, S4 shows the topic's new settings. Deleting a topic does not stop its rules from delivering either.
- `aws sns list-topics` returns an empty list on this storage engine. Keep your topic names, or read the ARNs from the bucket configuration and use `aws sns get-topic-attributes`.
- **Concurrent changes to one bucket can be lost**, although each request succeeds. Change the rules of a bucket one request at a time. S4 serializes its own changes and checks the result, but a CLI change made at the same instant as a save can still be missed.

### Read-Only Rules

S4 shows rules that it cannot fully represent, and never changes them when you save. `readOnlyReasons` says why:

| Reason             | Meaning                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `filter`           | A regex, metadata or tag filter                                                                  |
| `endpoint`         | The destination is not HTTP or HTTPS (for example Kafka)                                         |
| `topicSettings`    | The topic has settings other than the URL and `verify-ssl`                                       |
| `topicUnavailable` | The topic cannot be read, for example because it was deleted. The rule may still deliver events. |
| `event`            | The rule has `s3:UnknownEvent`, which cannot be saved again                                      |
| `duplicateId`      | Several rules of the bucket share this ID                                                        |

Read-only rules can be deleted in S4, except those sharing an ID (remove them with the `curl` command above, which removes one per call). Rules with the ID `.` or `..` also have to be removed with S3 tools.

The AWS CLI and SDKs **do not show metadata and tag filters**. If you read a configuration and `put` it back with them, those filters are lost and the rule matches more objects.

## Limits

All rules of a bucket are stored in a small, fixed space on the data volume, which other bucket settings share. How many fit depends on the filesystem and on the length of URLs, IDs and filters:

| Filesystem of the data volume | Rules per bucket | When full                                    |
| ----------------------------- | ---------------- | -------------------------------------------- |
| ext4                          | about 9          | `507`, S4 reports `NotificationLimitReached` |
| XFS                           | 100 or more      | `500` `UnknownError`                         |

Stored rules are not damaged when a change does not fit.

## S4 REST API

With authentication enabled, add `-H "Authorization: Bearer $TOKEN"` (see [Authentication](authentication.md)). Bucket names containing dots are not accepted by these routes.

### Get Rules

```
GET /api/notifications/:bucketName
```

```bash
curl http://localhost:5000/api/notifications/photos
```

```json
{
  "notifications": [
    {
      "id": "new-photos",
      "topicArn": "arn:aws:sns:default::photo-events",
      "endpoint": "http://webhook.example.com:8000/events",
      "verifySsl": true,
      "events": ["s3:ObjectCreated:*", "s3:ObjectRemoved:*"],
      "prefix": "incoming/",
      "suffix": ".jpg",
      "readOnly": false
    }
  ],
  "revision": "ab9924bf1a36e7c7ef6f00e69f1be2df"
}
```

`prefix` and `suffix` are omitted when not set. Read-only rules have `"readOnly": true` and `readOnlyReasons`. `endpoint` and `verifySsl` are `null` when the topic cannot be read.

### Set Rules

```
PUT /api/notifications/:bucketName
```

Replaces the bucket's editable rules with the list sent: rules that are missing from it are removed. Read-only rules are always left as they are.

| Field           | Required | Description                                                                                                                                                                                           |
| --------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`      | No       | From `GET`. The request fails with `409` if the rules or their topics changed since then. **Without it, the list replaces whatever is stored**, including rules added by other tools in the meantime. |
| `notifications` | Yes      | The list of rules                                                                                                                                                                                     |

Each rule:

| Field       | Required | Description                                             |
| ----------- | -------- | ------------------------------------------------------- |
| `id`        | No       | Generated (8 characters) if not given                   |
| `endpoint`  | Yes      | HTTP or HTTPS URL                                       |
| `events`    | Yes      | At least one event                                      |
| `verifySsl` | No       | Certificate verification for `https://`. Default `true` |
| `prefix`    | No       | Key prefix filter                                       |
| `suffix`    | No       | Key suffix filter                                       |

A read-only rule can be listed as `{"id": "...", "readOnly": true}`, so the output of `GET` can be sent back. A rule whose URL and certificate setting do not change keeps its topic.

URLs are stored as HTTP clients send them: `HTTP://Webhook.example.com:8000/my hook?to=a@example.com` is stored and returned as `http://webhook.example.com:8000/my%20hook?to=a%40example.com`.

Add a rule and keep the others (`GET` includes `revision`, so a concurrent change is detected):

```bash
curl -s http://localhost:5000/api/notifications/photos |
  jq '.notifications += [{
    "endpoint": "http://webhook.example.com:8000/audit",
    "events": ["s3:ObjectRemoved:*"]
  }]' |
  curl -X PUT http://localhost:5000/api/notifications/photos \
    -H "Content-Type: application/json" -d @-
```

```json
{ "message": "Notification configuration updated successfully" }
```

A save is not atomic. If a step fails, S4 puts the previous rules back, and logs any rule it could not restore.

### Delete a Rule

```
DELETE /api/notifications/:bucketName/:notificationId
```

URL-encode the ID. It removes the rule that has this ID now, whoever created it.

```bash
curl -X DELETE http://localhost:5000/api/notifications/photos/new-photos
```

```json
{ "message": "Notification removed successfully" }
```

### Test an Endpoint

```
POST /api/notifications/test-endpoint
```

```bash
curl -X POST http://localhost:5000/api/notifications/test-endpoint \
  -H "Content-Type: application/json" \
  -d '{"endpoint": "http://webhook.example.com:8000/events", "verifySsl": true}'
```

```json
{ "success": true, "statusCode": 200, "responseTimeMs": 11, "message": "Endpoint responded with status 200" }
```

A status outside 200-299 still has `"success": true`, with a `warning`; deliveries to such an endpoint fail. An endpoint that cannot be reached within 10 seconds gives `400`:

```json
{
  "success": false,
  "responseTimeMs": 3,
  "message": "Failed to reach endpoint: connect ECONNREFUSED 172.18.0.2:9999",
  "reason": "refused",
  "detail": "connect ECONNREFUSED 172.18.0.2:9999"
}
```

`reason` is `timeout`, `notFound`, `refused`, `reset` or `certificate`, and is omitted for other failures.

The body sent has the shape shown [above](#what-the-webhook-receives), with the event name `s3:TestEvent` and the bucket `test-bucket`. **The test is sent by the S4 backend, not by the storage engine**, so the two can differ in trusted certificates and proxy use.

## Errors

Errors have the form `{"error": "...", "message": "..."}`. Requests that fail validation have `"error": "Bad Request"`.

| Status | `error`                           | Cause and what to do                                                                        |
| ------ | --------------------------------- | ------------------------------------------------------------------------------------------- |
| 400    | `EndpointCredentialsNotSupported` | User name or password in the URL. Use a token in the path.                                  |
| 400    | `EndpointTooLong`                 | URL longer than 512 bytes. Shorten it.                                                      |
| 400    | `UnsupportedEvent`                | `s3:ObjectLifecycle:Expiration:AbortMultipartUpload` cannot be stored. Choose other events. |
| 400    | `DuplicateNotificationId`         | The same ID twice in one request.                                                           |
| 400    | `InvalidArgument`                 | Refused by the storage engine, for example an unknown event or an IPv6 literal in the URL.  |
| 404    | `NotFound`                        | No rule with this ID.                                                                       |
| 404    | `NoSuchBucket`                    | The bucket does not exist.                                                                  |
| 409    | `NotificationsChanged`            | Someone else changed the rules or their topics. `GET` again, check, and repeat.             |
| 409    | `ReadOnlyNotification`            | The request tries to change a read-only rule. Change it with S3 tools.                      |
| 409    | `AmbiguousNotificationId`         | Several rules share the ID. Remove them with S3 tools.                                      |
| 501    | `NotificationsNotSupported`       | S4 is connected to an external S3 server.                                                   |
| 507    | `NotificationLimitReached`        | The bucket has no room for more rules. Remove rules or shorten URLs. See [Limits](#limits). |

With the AWS CLI:

- `InvalidArgument ... Topic contains secrets that must be transmitted over a secure transport`: the URL has a user name or password (or an `@` after the host; encode it as `%40`).
- `argument of type 'NoneType' is not iterable`: some AWS CLI versions print this when the storage engine sends an error without a message, for example for a topic that does not exist (`404 NoSuchKey`) or a bucket with no room left (`507`). Run the command with `--debug` to see the response.
- `create-topic` with `persistent` fails: persistent (queued) delivery is not available.

## External S3 Servers

Notifications are only available while S4 is connected to its own storage engine, that is, when the S3 endpoint is `http://` with host `localhost` or a loopback address and port `7480` (the default). Otherwise the UI says that notifications are not available and the API answers `501`. This also applies if you point S4 at its own engine by another name or port. For other S3 servers, use their tools.
