# Troubleshooting Guide

Common issues and solutions for S4.

## Container Issues

### Container Won't Start

**Symptoms**:

- Container exits immediately
- `podman ps` doesn't show s4 container

**Diagnosis**:

```bash
# Check container logs
podman logs s4

# Check container status
podman ps -a | grep s4

# Inspect container
podman inspect s4
```

**Common Causes**:

1. **Ports already in use**:

```bash
# Check if ports are occupied
sudo lsof -i :5000
sudo lsof -i :7480

# Kill process using port
sudo kill -9 <PID>

# Or use different ports
podman run -d --name s4 -p 8080:5000 -p 8480:7480 ...
```

2. **Volume permission issues**:

```bash
# For rootless podman
podman unshare chown -R 0:0 /data/s4/rgw
podman unshare chown -R 0:0 /data/s4/storage

# Or run with user namespace mapping
podman run -d --name s4 --userns=keep-id ...
```

3. **Missing environment variables**:

```bash
# Check env vars
podman exec s4 env | grep AWS

# Verify required vars are set
# AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, etc.
```

### Container Keeps Restarting

**Symptoms**:

- Container in CrashLoopBackOff state
- Logs show repeated startup/shutdown

**Diagnosis**:

```bash
# View recent crashes
podman events --filter container=s4

# Check restart count
podman inspect s4 | grep -i restart

# View exit code
podman inspect s4 | grep -i exitcode
```

**Solutions**:

1. **Increase memory limit**:

```bash
podman run -d --name s4 --memory 4g ...
```

2. **Check health probe settings** (Kubernetes):

```yaml
# Increase initial delay
livenessProbe:
  initialDelaySeconds: 120 # Increase if slow startup
```

3. **Review logs for errors**:

```bash
podman logs s4 --tail 100
```

## Kubernetes/OpenShift Issues

### Pod Not Starting

**Symptoms**:

- Pod stuck in Pending state
- Pod shows ImagePullBackOff or ErrImagePull

**Diagnosis**:

```bash
# Check pod status
kubectl get pods -l app=s4

# Describe pod for events
kubectl describe pod <s4-pod>

# Check events
kubectl get events --field-selector involvedObject.name=<s4-pod>
```

**Common Causes**:

1. **ImagePullBackOff**:

```bash
# Check image name
kubectl get pod <s4-pod> -o jsonpath='{.spec.containers[0].image}'

# Verify image exists
podman pull quay.io/rh-aiservices-bu/s4:latest

# Check image pull secrets (if private registry)
kubectl get secrets

# Fix: Update deployment with correct image
kubectl set image deployment/s4 s4=quay.io/rh-aiservices-bu/s4:v1.0.0
```

2. **Insufficient Resources**:

```bash
# Check node resources
kubectl describe nodes | grep -A 5 "Allocated resources"

# Reduce resource requests
kubectl edit deployment s4
# Adjust: resources.requests.memory and resources.requests.cpu
```

3. **PVC Not Binding**:

```bash
# Check PVC status
kubectl get pvc

# If Pending, check storage class
kubectl get storageclass

# Describe PVC for details
kubectl describe pvc s4-data
```

### Pod Running But Not Ready

**Symptoms**:

- Pod shows 0/1 Ready
- Service not routing traffic

**Diagnosis**:

```bash
# Check readiness probe
kubectl describe pod <s4-pod> | grep -A 10 Readiness

# Test endpoint manually
kubectl exec <s4-pod> -- curl -f http://localhost:5000/api/disclaimer
```

**Solutions**:

1. **Increase readiness probe delay**:

```yaml
readinessProbe:
  initialDelaySeconds: 30 # Increase if slow startup
  periodSeconds: 10
```

2. **Check application logs**:

```bash
kubectl logs <s4-pod>
```

### Service Not Accessible

**Symptoms**:

- Cannot access S4 via service
- Connection refused or timeout

**Diagnosis**:

```bash
# Check service exists
kubectl get svc s4

# Check endpoints
kubectl get endpoints s4

# If no endpoints, pods aren't ready
kubectl get pods -l app=s4

# Test from another pod
kubectl run -it --rm debug --image=alpine --restart=Never -- sh
# Inside pod:
wget -O- http://s4:5000/
```

**Solutions**:

1. **Fix selector mismatch**:

```bash
# Check service selector
kubectl get svc s4 -o yaml | grep -A 3 selector

# Check pod labels
kubectl get pod <s4-pod> -o yaml | grep -A 3 labels

# Ensure they match
```

2. **Check network policies**:

```bash
kubectl get networkpolicies
kubectl describe networkpolicy <policy-name>
```

## Application Issues

### Authentication Not Working

**Symptoms**:

- Can't log in
- Always redirected to login page
- API returns 401 Unauthorized

**Diagnosis**:

```bash
# Check auth status
curl http://localhost:5000/api/auth/info

# Expected response (auth enabled):
# {"authMode":"simple","authRequired":true}

# Check credentials are set
kubectl get secret s4-credentials -o jsonpath='{.data.UI_USERNAME}' | base64 -d
kubectl get secret s4-credentials -o jsonpath='{.data.UI_PASSWORD}' | base64 -d
```

**Solutions**:

1. **Credentials not set**:

```bash
# Set credentials
kubectl create secret generic s4-credentials \
  --from-literal=UI_USERNAME=admin \
  --from-literal=UI_PASSWORD=pass \
  --dry-run=client -o yaml | kubectl apply -f -

# Restart deployment
kubectl rollout restart deployment/s4
```

2. **JWT secret mismatch** (multi-replica):

```bash
# Ensure JWT_SECRET is set in Secret
kubectl get secret s4-credentials -o jsonpath='{.data.JWT_SECRET}' | base64 -d

# If missing, set it
kubectl patch secret s4-credentials -p '{"stringData":{"JWT_SECRET":"shared-secret"}}'
kubectl rollout restart deployment/s4
```

### S3 Connection Failed

**Symptoms**:

- "Failed to connect to S3" errors
- Buckets not loading
- Upload/download fails

**Diagnosis**:

```bash
# Test S3 endpoint
curl -v http://localhost:7480/

# Check RGW logs
kubectl logs <s4-pod> | grep -i rgw

# Test with AWS CLI
aws s3 ls --endpoint-url http://localhost:7480
```

**Solutions**:

1. **RGW not running**:

```bash
# Check RGW process
kubectl exec <s4-pod> -- ps -ef | grep rgw-standalone

# Check supervision messages (restarts, give-ups)
kubectl logs <s4-pod> | grep entrypoint

# If the entrypoint gave up, restart the pod
kubectl delete pod <s4-pod>
```

2. **Incorrect credentials**:

```bash
# Verify S3 credentials match between backend and RGW
kubectl get secret s4-credentials -o yaml

# Test with correct credentials
export AWS_ACCESS_KEY_ID=s4admin
export AWS_SECRET_ACCESS_KEY=s4secret
aws s3 ls --endpoint-url http://localhost:7480
```

3. **External S3 configured but unreachable**:

```bash
# Check if external S3 is configured
kubectl get configmap s4-config -o yaml | grep AWS_S3_ENDPOINT

# Test external endpoint
curl -v https://s3.amazonaws.com/
```

### Web UI Shows "No Buckets Found" on an OpenSSL 3 / FIPS Host

**Symptoms**:

- The Web UI loads but lists no buckets
- `GET /api/buckets` returns 500
- The pod log shows an `S3 operation error` whose cause is
  `ERR_OSSL_EVP_UNSUPPORTED` / `error:0308010C:digital envelope routines::unsupported`
- The same RGW endpoint answers `aws s3 ls` and `curl` normally, so RGW itself is healthy

**Cause**: the backend adds a `Content-MD5` header to S3 requests for MinIO
compatibility. Computing that header needs MD5, and OpenSSL 3 in FIPS mode
disables OpenSSL's MD5, so releases that hashed with native crypto on every
request failed every backend S3 call while CLI access to port 7480 kept working.

Current AWS SDK releases do not fail there: when OpenSSL's MD5 is unavailable
they fall back to a pure-JavaScript MD5 implementation, and the header is still
sent. A host can only lose `Content-MD5` when no MD5 hasher can be constructed
at all. S4 now probes the hasher it will actually use at client construction
and installs the middleware when that probe succeeds; only when it fails is the
header skipped, with one warning.

This is **not** an `MD4` dependency, nor a deprecated AWS SDK crypto path.
`NODE_OPTIONS=--openssl-legacy-provider` is still accepted on Node.js 20 and 22,
but it only loads the legacy provider and does not restore MD5 where a FIPS
provider is enforced, so it is not a fix; pinning Node.js 18 is not one either
(it also ships OpenSSL 3).

**Diagnosis**:

```bash
# The backend logs a warning once when it skips the Content-MD5 header
kubectl logs <s4-pod> | grep 'Content-MD5'

# Prove native MD5 support directly: fails with 0308010C on a FIPS host.
# This diagnoses OpenSSL only, not the S4 outcome: the SDK's software
# fallback still produces Content-MD5 when this probe fails.
kubectl exec <s4-pod> -- node -e "require('crypto').createHash('md5').update('').digest()"
```

**Solutions**:

1. **Upgrade to a release containing the MD5 capability guard** (the first
   release after this fix). S4 then sends `Content-MD5` whenever the runtime's
   hasher can be constructed - including through the SDK's software MD5
   fallback - and only omits it, with one warning, when no hasher works.
2. **If an external S3 backend requires `Content-MD5` on `DELETE`** (the MinIO
   case the header exists for), run S4 on a runtime where the MD5 hasher can be
   constructed: a deployment whose backend rejects requests without that header
   needs the header, so check the warning above after upgrading.

### S3 Credentials Rejected After Restart (InvalidAccessKeyId)

**Symptoms**:

- S3 worked before a cluster/pod restart; after it, every S3 request returns
  `403 InvalidAccessKeyId`
- The web UI loads but shows no buckets
- RGW logs repeat:

```text
s3:list_buckets failed to prepare statement for Op(PrepareGetUser); Errmsg -no such column: AccessKeyID
s3:list_buckets In Process op Execute failed for fop(GetUser)
```

**Cause**: the RGW user database on the data volume (default path
`/var/lib/ceph/radosgw/dbstore-default_ns.db`) was created by an older rgw
build that used a different schema for the access-key join table. rgw
re-creates missing tables at startup but never alters existing ones, so the
stale schema survives restarts and every user-by-access-key lookup fails.
The fix in `docker/entrypoint.sh` repairs this automatically on startup.

**Immediate recovery** (one-time, on the running pod):

```bash
oc rsh <s4-pod> python3 - <<'PYEOF'
import os
import sqlite3

# Default path (rgw_posix_userdb_dir unset). If your deployment sets
# rgw_posix_userdb_dir, the DB is <dir>/dbstore-default_ns.db instead.
for candidate in ("/var/lib/ceph/radosgw/dbstore-default_ns.db",
                  "/var/lib/ceph/radosgw/db/userdb/dbstore-default_ns.db"):
    if os.path.exists(candidate):
        DB = candidate
        break
else:
    raise SystemExit("user DB not found in either known location")

ACCESS_KEY = "s4admin"  # your AWS_ACCESS_KEY_ID

con = sqlite3.connect(DB)
cur = con.cursor()
cur.execute('DROP TABLE IF EXISTS ""')
cur.execute('CREATE TABLE "" (AccessKeyID TEXT NOT NULL, '
            "UserID TEXT NOT NULL, PRIMARY KEY (AccessKeyID))")
owner = cur.execute("SELECT UserID FROM 'dbstore-default_ns_user_table' "
                    "WHERE AccessKeys IS NOT NULL LIMIT 1").fetchone()
if owner:
    cur.execute('INSERT INTO "" (AccessKeyID, UserID) VALUES (?, ?)',
                (ACCESS_KEY, owner[0]))
con.commit()
print("repaired", DB, "access-key table:", list(cur.execute('SELECT * FROM ""')))
con.close()
PYEOF

# Then restart the pod so rgw reopens the repaired database:
oc delete pod <s4-pod>
```

Bucket data is untouched; only the credential lookup table is repaired.

**Verification**:

```bash
oc exec <s4-pod> -- curl -s http://localhost:7480/ -o /dev/null -w '%{http_code}\n'
# 200; then log into the UI and confirm buckets are listed again.
```

### Buckets Cannot Be Created on Storage Without Extended Attributes

**Symptoms**:

- Creating a bucket from the Web UI or with `aws s3 mb` fails with
  `409 BucketAlreadyExists: Cannot modify existing bucket's zonegroup`
- The RGW pod log shows, for the first `PUT`,
  `could not write attribute user.X-RGW-POSIX-Bucket-Info for <bucket>: (95) Operation not supported`
  and `set_req_state_err err_no=95 resorting to 500`, and the request returns
  `500`; the client's retry then gets `409`
- `aws s3 ls` may even list the bucket name left behind by the rolled-back
  attempt
- On a release with the startup preflight, the pod instead logs
  `[xattr-preflight] ERROR: the S4 data volume at /var/lib/ceph/radosgw does not support user.* extended attributes.`
  and the container exits (`CrashLoopBackOff`)

**Cause**: the RGW posix backend keeps bucket metadata in `user.X-RGW-POSIX-*`
extended attributes. errno 95 (`EOPNOTSUPP`) means the filesystem refuses the
`user.*` namespace, so RGW cannot commit the bucket and rolls it back. NFS- and
SMB/CIFS-backed storage classes are the usual case; block-backed ReadWriteOnce
classes (for example `gp3-csi`, `thin-csi`, `ocs-storagecluster-ceph-rbd`)
support `user.*` xattrs.

`BucketAlreadyExists` here is a Ceph error-mapping quirk after the rollback. It
is **not** a zonegroup problem, and it is not evidence that the bucket exists.

**Diagnosis**:

From inside the pod, check that the data volume accepts `user.*` attributes:

```bash
oc rsh <s4-pod>
touch /var/lib/ceph/radosgw/probe && \
  setfattr -n user.test -v 1 /var/lib/ceph/radosgw/probe && \
  getfattr -d /var/lib/ceph/radosgw/probe; rm -f /var/lib/ceph/radosgw/probe
```

This prints `user.test="1"` when the volume is usable, and
`Operation not supported` when it is not. Then check the storage class:

```bash
oc get pvc -n <namespace> s4-data \
  -o custom-columns=NAME:.metadata.name,SC:.spec.storageClassName
```

The PVC is `<fullname>-data` for a Helm release named after the chart, or the
claim named by `storage.data.existingClaim`.

**Solutions**:

1. **Provision the data volume from a storage class that supports `user.*`
   extended attributes** — set `storage.data.storageClass` (see
   `charts/s4/values.yaml`). On an existing install the PVC must be replaced:
   its storage class cannot be changed in place, and the pod is
   `ReadWriteOnce`, so this is a stop-copy-start operation, not a Helm value
   flip.
2. **Start anyway with `S4_SKIP_XATTR_CHECK=1`** — this escape hatch bypasses
   the startup probe only; it does **not** make bucket creation work on a
   volume without `user.*` xattrs. On a Helm install, set it with
   `--set extraEnv[0].name=S4_SKIP_XATTR_CHECK --set-string extraEnv[0].value=1`
   (or an equivalent `extraEnv` list entry in your values file, written as the
   quoted string `value: "1"`).

**Cleanup of a half-created bucket**: a failed create can leave a directory
behind. List the buckets first with `ls /var/lib/ceph/radosgw/buckets/`; if the
failed name left an empty directory, remove it with
`rmdir /var/lib/ceph/radosgw/buckets/<name>` (`rmdir` refuses a non-empty
directory). If anything is inside it, keep it and investigate instead of
deleting it.

**Verification**: after moving to a suitable storage class, the startup log has
no `[xattr-preflight]` error, and `aws s3 mb s3://<name>` succeeds. A `409` for
a bucket that `aws s3 ls` does not list means the volume is still wrong.

### Upload/Download Fails

**Symptoms**:

- File upload hangs or fails
- Download produces corrupted files
- "Request Entity Too Large" errors

**Diagnosis**:

```bash
# Check backend logs
kubectl logs <s4-pod> | grep -i upload
kubectl logs <s4-pod> | grep -i download

# Check file size limit
kubectl get configmap s4-config -o yaml | grep MAX_FILE_SIZE_GB
```

**Solutions**:

1. **File too large**:

```bash
# Increase max file size
kubectl edit configmap s4-config
# Set MAX_FILE_SIZE_GB: "50"

kubectl rollout restart deployment/s4
```

2. **Network timeout**:

```bash
# Increase timeout in reverse proxy/ingress
# For Nginx:
proxy_read_timeout 600s;
proxy_send_timeout 600s;
```

3. **Disk full**:

```bash
# Check PVC usage
kubectl exec <s4-pod> -- df -h /var/lib/ceph/radosgw

# Expand PVC if needed
kubectl edit pvc s4-data
# Increase: spec.resources.requests.storage
```

## Notification / Webhook Issues

### Webhooks Not Firing

**Symptoms**:

- Webhook endpoint not receiving any requests
- No notification-related entries in logs

**Diagnosis**:

```bash
# Check notification configuration exists
curl http://localhost:5000/api/notifications/my-bucket \
  -H "Authorization: Bearer $TOKEN"

# Test endpoint reachability from S4
curl -X POST http://localhost:5000/api/notifications/test-endpoint \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"endpoint": "https://example.com/webhook"}'

# Check S4 logs for webhook dispatch errors
kubectl logs <s4-pod> | grep -i webhook
kubectl logs <s4-pod> | grep -i notification

# Verify bucket directory exists on disk
kubectl exec <s4-pod> -- ls -la /var/lib/ceph/radosgw/buckets/my-bucket
```

**Common Causes**:

1. **Bucket directory does not exist** - The filesystem watcher requires the bucket data directory to exist at `BUCKET_DATA_PATH/<bucketName>`. If the bucket was created on an external S3 or the path is misconfigured, the watcher cannot start.

2. **Endpoint unreachable from S4** - The webhook URL must be reachable from the S4 container. Use the test endpoint feature to verify.

3. **Restrictive filters** - Prefix and suffix filters may be too narrow. Check that your object keys match the configured filters.

4. **Debounce delay** - Events are debounced with a 200ms delay. Very rapid changes may be collapsed into a single event.

5. **Dotfiles ignored** - Files starting with `.` (hidden files, editor temp files) are intentionally filtered out and do not trigger notifications.

### Webhook Receiving Unexpected Events

**Symptoms**:

- Receiving more events than expected
- Duplicate or unexpected event types

**Solutions**:

1. **Add filters** - Use prefix and suffix filters to narrow which objects trigger notifications

2. **Editor temp files** - Some editors create temporary files during save operations (e.g., `file.txt~`, `file.txt.swp`). While dotfiles are filtered, non-dot temp files may trigger events. Use suffix filters to target specific file types.

3. **Debounce** - A single save operation may generate multiple filesystem events (create + modify). The 200ms debounce handles most cases, but some edge cases may slip through.

### Notifications Lost After Restart

**Symptoms**:

- Notification configurations disappear after S4 restarts
- Webhooks stop firing after restart

**Diagnosis**:

```bash
# Check if notification store file exists and has content
kubectl exec <s4-pod> -- cat /var/lib/ceph/radosgw/db/notifications.json

# Check file permissions
kubectl exec <s4-pod> -- ls -la /var/lib/ceph/radosgw/db/notifications.json

# Check if the storage path is on a persistent volume
kubectl describe pod <s4-pod> | grep -A 5 "Mounts"
```

**Solutions**:

1. **Mount persistent storage** - Ensure `/var/lib/ceph/radosgw/db/` is backed by a PersistentVolumeClaim. Without persistent storage, the notification configuration file is lost on restart.

2. **Check file permissions** - The S4 process must have read/write access to the `NOTIFICATION_STORE_PATH` directory.

### Test Endpoint Fails but Webhook Works (or Vice Versa)

**Symptoms**:

- Test endpoint returns failure but actual webhooks are delivered successfully
- Test endpoint succeeds but real events are not received

**Solutions**:

1. **Event type filtering** - The test endpoint sends `s3:TestEvent`, which is a special event type. Your webhook receiver may filter or handle it differently than production events like `s3:ObjectCreated:Put`.

2. **Network intermittency** - The test and production webhooks use the same 5-second timeout. Network conditions may vary between test time and event time.

3. **Endpoint routing** - Some webhook receivers route based on the `eventName` field. Ensure your receiver accepts both `s3:TestEvent` and the production event types you configured.

## Performance Issues

### High Memory Usage

**Symptoms**:

- OOMKilled events
- Pod restarts frequently
- Slow response times

**Diagnosis**:

```bash
# Check memory usage
kubectl top pod <s4-pod>

# Check OOM events
kubectl get events | grep OOM

# View memory limits
kubectl describe pod <s4-pod> | grep -A 5 Limits
```

**Solutions**:

1. **Increase memory limits**:

```yaml
resources:
  requests:
    memory: '1Gi'
  limits:
    memory: '4Gi'
```

2. **Reduce concurrent transfers**:

```bash
# Lower MAX_CONCURRENT_TRANSFERS
kubectl edit configmap s4-config
# Set MAX_CONCURRENT_TRANSFERS: "1"
```

### Slow Response Times

**Symptoms**:

- UI loads slowly
- API requests timeout
- File operations take too long

**Diagnosis**:

```bash
# Check CPU usage
kubectl top pod <s4-pod>

# Check backend logs for slow requests
kubectl logs <s4-pod> | grep "responseTime"

# Check if hitting resource limits
kubectl describe pod <s4-pod> | grep -i throttl
```

**Solutions**:

1. **Increase CPU limits**:

```yaml
resources:
  requests:
    cpu: '500m'
  limits:
    cpu: '2000m'
```

2. **Scale horizontally** (if using external S3):

```bash
kubectl scale deployment/s4 --replicas=3
```

3. **Use faster storage**:

```bash
# Switch to SSD storage class
kubectl edit pvc s4-data
# Change: spec.storageClassName: "fast-ssd"
```

## Network Issues

### Cannot Access Web UI

**Symptoms**:

- Browser shows "Connection refused"
- Timeout when accessing URL

**Diagnosis**:

```bash
# Check service
kubectl get svc s4

# Check ingress
kubectl get ingress s4

# Check if pod is ready
kubectl get pods -l app=s4

# Test from within cluster
kubectl run -it --rm debug --image=alpine --restart=Never -- wget -O- http://s4:5000/
```

**Solutions**:

1. **Port forwarding** (temporary):

```bash
kubectl port-forward svc/s4 5000:5000
# Access at http://localhost:5000
```

2. **Fix ingress/route**:

```bash
# OpenShift - create route
oc expose svc/s4

# Kubernetes - check ingress
kubectl describe ingress s4
```

### CORS Errors

**Symptoms**:

- Browser console shows CORS errors
- "Access-Control-Allow-Origin" errors

**Diagnosis**:

```bash
# Check ALLOWED_ORIGINS setting
kubectl get configmap s4-config -o yaml | grep ALLOWED_ORIGINS
```

**Solutions**:

```bash
# Update allowed origins
kubectl edit configmap s4-config
# Set ALLOWED_ORIGINS: "https://s4.example.com,https://app.example.com"

kubectl rollout restart deployment/s4
```

## Data Issues

### Lost Data After Restart

**Symptoms**:

- Buckets/objects disappear after pod restart
- S4 appears empty

**Diagnosis**:

```bash
# Check if PVCs are bound
kubectl get pvc

# Check PV exists
kubectl get pv

# Check if volume mounted
kubectl describe pod <s4-pod> | grep -A 5 Mounts
```

**Solutions**:

1. **PVC not created**:

```bash
kubectl apply -f kubernetes/s4-pvc.yaml
kubectl rollout restart deployment/s4
```

2. **Using emptyDir** (ephemeral):

```yaml
# Fix: Change from emptyDir to PVC
volumes:
  - name: s4-data
    persistentVolumeClaim:
      claimName: s4-data
```

## Debugging Commands

### Container

```bash
# Shell into container
podman exec -it s4 /bin/bash

# Check processes
podman top s4

# Check resource usage
podman stats s4

# View container configuration
podman inspect s4 | jq
```

### Kubernetes

```bash
# Shell into pod
kubectl exec -it <s4-pod> -- /bin/bash

# Check processes
kubectl exec <s4-pod> -- ps aux

# Save container logs
kubectl logs <s4-pod> > s4.log

# Port forward for debugging
kubectl port-forward <s4-pod> 5000:5000 7480:7480
```

## Getting Help

If issues persist:

1. **Gather Information**:

   - Pod/container logs
   - Event logs
   - Configuration (Secret, ConfigMap)
   - Resource usage

2. **Check Documentation**:

   - [FAQ](./faq.md)
   - [GitHub Issues](https://github.com/rh-aiservices-bu/s4/issues)

3. **Create Issue**:
   - Describe problem
   - Include logs and configuration
   - List troubleshooting steps attempted

## Related Documentation

- [Monitoring](./monitoring.md) - Monitoring and observability
- [FAQ](./faq.md) - Frequently asked questions
- [Configuration](../deployment/configuration.md) - Environment variables
- [Production Readiness](../deployment/production-readiness.md) - Production checklist
