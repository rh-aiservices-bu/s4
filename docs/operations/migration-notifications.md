# Upgrading to Native Bucket Notifications

**Applies to**: upgrading from S4 0.4.x or 0.5.0. Coming from 0.3.x or earlier, follow [Upgrading to 0.4](migration-0.4.md): its data cannot be kept. For everything else that changes, see [Upgrading to 0.6](migration-0.6.md).

S4 used to watch the data volume and send webhooks itself. Notifications are now stored and delivered by the storage engine (Ceph RGW). Existing notifications are imported automatically at the first start, but delivery, payload and API have changed. See the [Notifications API](../api/notifications.md) for the full behavior.

## Before You Upgrade

**Remove the notifications you no longer use.** They are imported like the others, and uploads and deletes now wait for every webhook:

- A receiver that accepts the connection but never answers holds each write for about **5 minutes**.
- A host that does not respond at all adds about 3 seconds to each write.
- The waits add up over all rules that match, and over every object of a bulk delete.

## What Breaks

**Webhook receivers**

- **Uploads and deletes now wait for the webhook.** Before, delivery was in the background with a 5-second timeout. A slow receiver now slows every matching write.
- The payload changed: `eventVersion` is `2.2` (was `2.1`), `eventSource` is `ceph:s3` (was `aws:s3`), `eventTime` is often `"0.000000"`, and there are more fields. A removal reports the size of the removed object (was `0`). Deleting an object that does not exist also raises `s3:ObjectRemoved:Delete`, with size `0` and an empty `eTag`.
- Event names are specific: large files raise `s3:ObjectCreated:CompleteMultipartUpload` and copies `s3:ObjectCreated:Copy`, not `Put`. Versioned buckets raise `s3:ObjectRemoved:DeleteMarkerCreated`.
- Objects whose name starts with `.` now raise events. Files changed directly on the data volume no longer do.
- Redirects are not followed.

**Endpoints**

- URLs with a user name or password are refused. Use a secret token in the path instead.
- IPv6 literal addresses are refused.
- URLs longer than 512 bytes, the supported maximum, are refused. The length is counted after percent-encoding, so a space or a non-ASCII character counts as several bytes.
- Certificates are checked against the **system CA bundle** of the container only. S4 0.5.0 also trusted the service account and Open Data Hub CA files, so a certificate signed by one of those (for example an OpenShift service certificate) now fails until the CA is [added to the bundle](../api/notifications.md#private-ca).
- Proxy variables: uppercase `HTTP_PROXY` no longer applies to `http://` webhooks, only the lowercase `http_proxy` does. `HTTPS_PROXY` still applies to `https://` webhooks, and `ALL_PROXY` to both. Set `NO_PROXY` for receivers that must be reached directly.

**API clients**

- Imported rules get **new IDs**.
- `GET` also returns `topicArn`, `verifySsl`, `readOnly` and `revision`, and can return rules made with other tools.
- `PUT` never removes or changes read-only rules.
- `GET` and `PUT` for a bucket that does not exist return `404` (they used to succeed).
- New error statuses: `409`, `501` and `507`. See [Errors](../api/notifications.md#errors).
- The endpoint test waits up to 10 seconds (was 5), sends the new payload and returns `responseTimeMs`.
- A bucket holds a limited number of rules, about 9 on ext4. See [Limits](../api/notifications.md#limits).

**Configuration**

- `BUCKET_DATA_PATH` is no longer used.
- `NOTIFICATION_STORE_PATH` is only read by the import. Keep it set for the upgrade if you had changed it.
- Notifications work only with the built-in storage engine (`http://localhost:7480`).

## Upgrade Step by Step

### 1. Review what you have

With the old version running, save a copy of the old notification file. For Kubernetes, use `kubectl exec deploy/s4 -n s4 --` in place of `podman exec s4`.

```bash
podman exec s4 cat /var/lib/ceph/radosgw/db/notifications.json > notifications-backup.json

# Endpoints that will NOT be imported: credentials, IPv6 literals, longer than 512 bytes.
# Lengths are counted here before percent-encoding: also check long URLs with spaces or non-ASCII characters.
jq -r '.buckets | to_entries[] | .key as $bucket | .value[]
  | select((.endpoint | test("://[^/?#]*@")) or (.endpoint | test("://\\[")) or (.endpoint | utf8bytelength > 512))
  | "\($bucket): \(.endpoint)"' notifications-backup.json
```

No file means there is nothing to import. The output can contain passwords; keep it and the backup private.

Change those endpoints, and check that your receivers answer quickly, accept the new payload and have a certificate that will be trusted.

### 2. Upgrade

Keep the same data volume. Replace the container, or upgrade the Helm release:

```bash
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 \
  -n s4 --reset-then-reuse-values   # Helm 3.14+
```

The import runs in the background at startup. Uploads made before it has finished raise no events.

### 3. Check the log

```bash
podman logs s4 2>&1 | grep "Notification migration"
# or: kubectl logs deploy/s4 -n s4 | grep "Notification migration"
```

A finished import ends with (shown here without the JSON log wrapper):

```text
Notification migration finished: 2 imported, 0 already present, 1 for missing buckets, 1 refused. The former file is now /var/lib/ceph/radosgw/db/notifications.json.migrated.
```

Each entry that was not imported has its own line, and is **only** reported there:

```text
Notification migration: not imported, bucket "my-bucket", old ID "01bfab9f-776e-4edc-ad7a-745ac32e5cfa", endpoint http://webhook.example.com:8000. Reason: EndpointCredentialsNotSupported: Endpoint URLs with a user name or password are not supported. Put a secret token in the URL path instead. The full entry stays in /var/lib/ceph/radosgw/db/notifications.json.migrated.
Notification migration: not imported, bucket "gone", old ID "old-1", endpoint http://webhook.example.com:8000. Reason: the bucket does not exist. The full entry stays in /var/lib/ceph/radosgw/db/notifications.json.migrated.
```

Add such notifications again by hand.

| Log message                                        | Meaning                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `... not imported yet (...), trying again`         | The storage engine is not ready, or a request failed. S4 retries for several minutes.           |
| `... giving up with N notification(s)`             | Some entries are still to do. They stay in `notifications.json` and the next start tries again. |
| `... not connected to the built-in storage engine` | Nothing was imported. The import runs at the next start that uses the built-in engine.          |
| `... is not a notification store`                  | The file is not readable as JSON of the expected form. It is left as it is.                     |
| `... cannot update` / `cannot rename`              | The data volume is read-only or full. Nothing is lost.                                          |

What is not carried over: endpoints refused as above, or not HTTP(S); entries of buckets that no longer exist; rules that do not fit in the bucket's [rule space](../api/notifications.md#limits) (imported in file order); and the old IDs. Imported rules verify certificates, and their URLs are stored encoded (a space becomes `%20`).

### 4. Verify

Open the bell icon of each bucket, or run `aws s3api get-bucket-notification-configuration`, then upload a test object and check your receiver. A failed delivery appears in the log as `notification endpoint send failed`, **with the full URL**, including any token in it.

## Files Left on the Data Volume

- `notifications.json.migrated`: a copy of the original file, endpoints and passwords included. Delete it once you no longer need it.
- `notifications.json` with `"partial": true`: written when only some entries could be handled. It lists what is still to do; `.migrated` holds the whole original. S4 removes it when done.

If S4 is stopped in the middle of the import, a rule that you delete before the next start can be imported again.

## Going Back to the Old Version

The old version does not remove native rules, and the storage engine keeps delivering them, so **every event would arrive twice**. Remove them first.

1. With the new version still running, clear the rules of every bucket. This also removes rules made with other tools. For Kubernetes, first run `kubectl port-forward svc/s4 7480:7480 -n s4` in another terminal, and add `-n s4` to the `kubectl exec` of the next step.

   ```bash
   export AWS_ACCESS_KEY_ID=s4admin AWS_SECRET_ACCESS_KEY=s4secret AWS_DEFAULT_REGION=us-east-1
   export AWS_ENDPOINT_URL=http://localhost:7480
   for bucket in $(aws s3api list-buckets --query 'Buckets[].Name' --output text); do
     aws s3api put-bucket-notification-configuration --bucket "$bucket" --notification-configuration '{}'
   done
   ```

2. Restore the old file:

   ```bash
   podman exec s4 cp /var/lib/ceph/radosgw/db/notifications.json.migrated \
     /var/lib/ceph/radosgw/db/notifications.json
   ```

3. Start the old image right away (a restart of the new version would import the file again).

The restored file holds what existed at the time of the upgrade. Changes made since are not in it.
