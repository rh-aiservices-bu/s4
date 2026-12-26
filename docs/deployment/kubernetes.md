# Kubernetes Deployment

Comprehensive guide for deploying S4 on Kubernetes.

## Overview

S4 can be deployed to Kubernetes using **Helm charts** (recommended) or raw manifests. The deployment includes:

- Deployment with single replica
- ClusterIP Service for internal access
- NodePort Service for external access (optional)
- PersistentVolumeClaims for data storage
- ConfigMap for configuration
- Secret for credentials
- Optional Ingress for external HTTPS access (Web UI)
- Optional Ingress for external S3 API access
- Optional OpenShift Route for OpenShift deployments

## Deployment Methods

| Method                 | Best For           | Advantages                              |
| ---------------------- | ------------------ | --------------------------------------- |
| **Helm** (Recommended) | Production, GitOps | Easy configuration, upgrades, rollbacks |
| Raw Manifests          | Simple deployments | No Helm required, direct kubectl apply  |

The chart is also published as an OCI artefact at
`oci://quay.io/rh-aiservices-bu/s4-chart/s4`, so it installs without cloning the
repository; both methods below stay valid.

## Deployment Architecture

S4 is designed for **single-replica deployment only**. The architecture decisions include:

- **SQLite Backend**: Ceph RGW uses SQLite for persistence, which doesn't support concurrent access from multiple pods
- **Attached Volume**: Data is stored on a ReadWriteOnce PVC, not shared storage
- **In-Memory State**: Rate limiting and session management use in-memory storage

This means:

- ✅ No Redis or external state store required
- ✅ JWT secret generation on startup is acceptable
- ✅ In-memory rate limiting works correctly
- ⚠️ Scaling beyond 1 replica requires architecture changes (RWX storage, external session store)

> **⚠️ Security Warning**: The default internal S3 credentials (`s4admin`/`s4secret`) in the example manifests are for development only. Always update the Secret with production credentials before deploying.

## Prerequisites

- Kubernetes 1.20+ cluster
- Helm 3.x (for Helm deployment)
- `kubectl` CLI tool
- At least 2GB RAM per pod
- 10GB persistent storage
- The S4 data volume must support `user.*` extended attributes: RGW keeps bucket
  metadata in them, and NFS/SMB-backed storage classes usually do not. See
  [extended attributes troubleshooting](../operations/troubleshooting.md#buckets-cannot-be-created-on-storage-without-extended-attributes).

---

## Helm Deployment (Recommended)

### Quick Start

```bash
# Install straight from the registry (no clone needed)
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version <chart-version> \
  --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password
```

`--version` pins the published chart; omit it to take the newest one. The chart
version tracks the S4 release version. Or install from a local clone:

```bash
# Clone the repository
git clone https://github.com/rh-aiservices-bu/s4.git
cd s4

# Install from the published chart (no clone needed)
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password

# Or install from a local clone:
# git clone https://github.com/rh-aiservices-bu/s4.git
# helm install s4 ./charts/s4 --namespace s4 --create-namespace \
#   --set auth.username=admin \
#   --set auth.password=your-secure-password

# Check deployment status
kubectl get pods -n s4 -l app.kubernetes.io/name=s4

# Port-forward to access locally
kubectl port-forward svc/s4 5000:5000 7480:7480 -n s4

# Access the web UI
open http://localhost:5000
```

### Using Makefile

```bash
# Deploy using Helm
make deploy NAMESPACE=s4

# Remove deployment
make undeploy NAMESPACE=s4
```

### Helm Configuration

Create a `values.yaml` file to customize your deployment:

```yaml
# values.yaml - Production example
image:
  repository: quay.io/rh-aiservices-bu/s4
  tag: ''  # empty = chart's appVersion
  pullPolicy: Always

# Enable authentication
auth:
  enabled: true
  username: admin
  password: your-secure-password
  jwtSecret: your-random-secret-key-min-32-chars

# Storage configuration
storage:
  data:
    size: 100Gi
    # storageClass: ""  # Leave empty to use cluster default
  localStorage:
    size: 500Gi
    # storageClass: ""  # Leave empty to use cluster default

# Resource limits
resources:
  requests:
    cpu: 500m
    memory: 1Gi
  limits:
    cpu: 2000m
    memory: 4Gi
```

Deploy with custom values:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --create-namespace -f values.yaml
```

### Common Helm Scenarios

> **Note:** Authentication is enabled by default. All installation examples require `--set auth.username=... --set auth.password=...` unless `--set auth.enabled=false` is specified.

#### Basic Installation

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password
```

#### Without Authentication

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.enabled=false
```

#### With Ingress (Web UI)

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set ingress.enabled=true \
  --set "ingress.hosts[0].host=s4.example.com" \
  --set "ingress.hosts[0].paths[0].path=/" \
  --set "ingress.hosts[0].paths[0].pathType=Prefix"
```

#### With Ingress (Web UI + S3 API)

To also expose the S3 API externally for use with `aws s3`, `mc`, or other S3 clients:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set ingress.enabled=true \
  --set "ingress.hosts[0].host=s4.example.com" \
  --set "ingress.hosts[0].paths[0].path=/" \
  --set "ingress.hosts[0].paths[0].pathType=Prefix" \
  --set ingress.s3Api.enabled=true \
  --set "ingress.s3Api.hosts[0].host=s3.s4.example.com" \
  --set "ingress.s3Api.hosts[0].paths[0].path=/" \
  --set "ingress.s3Api.hosts[0].paths[0].pathType=Prefix"
```

> **Warning:** Exposing the S3 API externally has security implications. Ensure proper authentication and network policies are in place.

#### With OpenShift Route

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set route.enabled=true \
  --set route.host=s4.apps.example.com
```

#### With Existing PVCs

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set storage.data.existingClaim=my-data-pvc \
  --set storage.localStorage.existingClaim=my-storage-pvc
```

#### With Existing Secret

```bash
# Create secret first. With auth.enabled (the default) UI_USERNAME and UI_PASSWORD are required:
# without them the web UI refuses every request
kubectl create secret generic my-s4-credentials \
  --from-literal=AWS_ACCESS_KEY_ID=mykey \
  --from-literal=AWS_SECRET_ACCESS_KEY=mysecret \
  --from-literal=UI_USERNAME=admin \
  --from-literal=UI_PASSWORD=your-secure-password \
  -n s4

# Deploy using existing secret
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 \
  --set s3.existingSecret=my-s4-credentials
```

#### With an Initial Bucket

To have one bucket created automatically after the install:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 --namespace s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set initialBucket=my-bucket
```

The bucket is created by a `post-install` Job that runs inside the cluster and calls
the internal S3 API through the chart's `ClusterIP` Service, so port 7480 stays
unexposed. The Job uses the chart's S3 credentials (`s3.accessKeyId`/`s3.secretAccessKey`
or `s3.existingSecret`), retries until S3 answers, treats an existing bucket as success,
and never runs on `helm upgrade`. It requires the built-in S3 engine: with a custom
`s3.endpoint` the install fails at render time. A failed hook keeps its Job for
inspection (`kubectl logs -n s4 job/s4-initial-bucket`). Raw-manifest deployments do
not provide this feature.

### Helm Values Reference

See the [Helm chart README](../../charts/s4/README.md) for complete values documentation.

Key configuration groups:

| Group             | Description                                     |
| ----------------- | ----------------------------------------------- |
| `image.*`         | Container image settings                        |
| `s3.*`            | S3 backend configuration                        |
| `auth.*`          | Authentication settings                         |
| `storage.*`       | PVC sizes and storage classes                   |
| `resources.*`     | CPU and memory limits                           |
| `service.*`       | Service type and ports                          |
| `ingress.*`       | Web UI Ingress configuration                    |
| `ingress.s3Api.*` | S3 API Ingress configuration (optional)         |
| `route.*`         | Web UI OpenShift Route configuration            |
| `route.s3Api.*`   | S3 API OpenShift Route configuration (optional) |

### Upgrading with Helm

Coming from 0.4.x or 0.5.0, read [Upgrading to 0.6](../operations/migration-0.6.md) first.

**Behind an OAuth proxy** or another login of its own, with `auth.enabled` left at `true` and an existing Secret
without `UI_USERNAME`/`UI_PASSWORD`: set `auth.enabled=false` before upgrading, or the web UI refuses every request.
With the raw manifests in `kubernetes/`, remove `DISABLE_AUTH` from the ConfigMap instead.

```bash
# Upgrade with new values
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 -f values.yaml

# Upgrade with reusing existing values
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --reset-then-reuse-values  # Helm 3.14+: required because image.tag defaults to the chart's appVersion

# View release history
helm history s4 -n s4

# Rollback to previous release
helm rollback s4 1 -n s4
```

### Uninstalling

```bash
# Uninstall release
helm uninstall s4 -n s4

# Note: PVCs are not deleted automatically
# To remove all data:
kubectl delete pvc -l app.kubernetes.io/instance=s4 -n s4
```

---

## Raw Manifest Deployment (Legacy)

For users who prefer not to use Helm, raw manifests are available in the `kubernetes/` directory.

### Quick Start

```bash
# Deploy all resources
kubectl apply -f kubernetes/

# Check deployment status
kubectl get pods -l app=s4

# Port-forward to access locally
kubectl port-forward svc/s4 5000:5000 7480:7480

# Access the web UI
open http://localhost:5000
```

### Using Makefile

```bash
# Deploy using raw manifests
make deploy-raw NAMESPACE=default

# Remove deployment
make undeploy-raw NAMESPACE=default
```

### Manifests Overview

The `kubernetes/` directory contains:

```
kubernetes/
├── s4-secret.yaml        # Credentials (S3, UI auth)
├── s4-configmap.yaml     # Configuration (regions, ports)
├── s4-pvc.yaml           # Persistent Volume Claims
├── s4-deployment.yaml    # Deployment specification
├── s4-service.yaml       # Service definitions
├── s4-route.yaml         # OpenShift Route for Web UI (optional)
├── s4-route-s3.yaml      # OpenShift Route for S3 API (optional)
└── s4-ingress-s3.yaml    # Kubernetes Ingress for S3 API (optional)
```

### Step-by-Step Deployment

#### Step 1: Namespace (Optional)

```bash
# Create dedicated namespace
kubectl create namespace s4

# Set as default
kubectl config set-context --current --namespace=s4
```

#### Step 2: Configuration

##### Secret (Credentials)

```yaml
# kubernetes/s4-secret.yaml
apiVersion: v1
kind: Secret
metadata:
  name: s4-credentials
type: Opaque
stringData:
  AWS_ACCESS_KEY_ID: 's4admin'
  AWS_SECRET_ACCESS_KEY: 's4secret'
  UI_USERNAME: 'admin'
  UI_PASSWORD: 'pass'
  JWT_SECRET: 'your-random-secret-key'
```

**Important**: Update credentials before deployment!

```bash
# Apply secret
kubectl apply -f kubernetes/s4-secret.yaml

# Or create from command line
kubectl create secret generic s4-credentials \
  --from-literal=AWS_ACCESS_KEY_ID=s4admin \
  --from-literal=AWS_SECRET_ACCESS_KEY=s4secret \
  --from-literal=UI_USERNAME=admin \
  --from-literal=UI_PASSWORD=pass \
  --from-literal=JWT_SECRET=your-random-secret-key
```

##### ConfigMap (Configuration)

```yaml
# kubernetes/s4-configmap.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: s4-config
data:
  AWS_DEFAULT_REGION: 'us-east-1'
  PORT: '5000'
  MAX_FILE_SIZE_GB: '20'
  MAX_CONCURRENT_TRANSFERS: '2'
```

```bash
# Apply ConfigMap
kubectl apply -f kubernetes/s4-configmap.yaml
```

#### Step 3: Persistent Storage

```yaml
# kubernetes/s4-pvc.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: s4-data
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 10Gi
  storageClassName: standard # Adjust for your cluster
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: s4-local-storage
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 20Gi
  storageClassName: standard # Adjust for your cluster
```

```bash
# Apply PVCs
kubectl apply -f kubernetes/s4-pvc.yaml

# Check PVC status
kubectl get pvc
```

**Storage Class**: Adjust `storageClassName` for your cluster:

- AWS EKS: `gp2`, `gp3`
- Azure AKS: `managed-premium`
- GCP GKE: `standard`, `premium-rwo`
- OpenShift: `gp2-csi`, `ocs-storagecluster-ceph-rbd`

#### Step 4: Deployment

```bash
# Apply deployment
kubectl apply -f kubernetes/s4-deployment.yaml

# Watch pod creation
kubectl get pods -l app=s4 -w

# Check pod logs
kubectl logs -l app=s4 -f
```

#### Step 5: Service

```bash
# Apply service
kubectl apply -f kubernetes/s4-service.yaml

# Check service
kubectl get svc s4
```

---

## Accessing S4

### Port Forwarding (Development)

```bash
# Forward both ports
kubectl port-forward svc/s4 5000:5000 7480:7480

# Access Web UI
open http://localhost:5000

# Test S3 API
aws s3 ls --endpoint-url http://localhost:7480
```

### NodePort (Testing)

With Helm:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set service.nodePort.enabled=true
```

With raw manifests, the NodePort service is included in `s4-service.yaml`:

```bash
# Get NodePort
kubectl get svc s4-nodeport

# Access via node IP and port
# http://<node-ip>:<node-port>
```

### Ingress (Production)

By default, Ingress exposes only the **Web UI** (port 5000). The **S3 API** (port 7480) remains cluster-internal unless explicitly enabled.

#### Web UI Ingress

With Helm:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set ingress.enabled=true \
  --set ingress.className=nginx \
  --set "ingress.hosts[0].host=s4.example.com" \
  --set "ingress.hosts[0].paths[0].path=/" \
  --set "ingress.hosts[0].paths[0].pathType=Prefix" \
  --set "ingress.tls[0].secretName=s4-tls" \
  --set "ingress.tls[0].hosts[0]=s4.example.com"
```

With raw manifests, create an Ingress manually:

```yaml
# ingress.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: s4
  annotations:
    kubernetes.io/ingress.class: nginx
    cert-manager.io/cluster-issuer: letsencrypt-prod
spec:
  tls:
    - hosts:
        - s4.example.com
      secretName: s4-tls
  rules:
    - host: s4.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: s4
                port:
                  number: 5000
```

#### S3 API Ingress (Optional)

To also expose the S3 API externally, enable a separate Ingress with its own hostname:

With Helm:

```bash
helm install s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --create-namespace \
  --set auth.username=admin \
  --set auth.password=your-secure-password \
  --set ingress.enabled=true \
  --set "ingress.hosts[0].host=s4.example.com" \
  --set "ingress.hosts[0].paths[0].path=/" \
  --set "ingress.hosts[0].paths[0].pathType=Prefix" \
  --set ingress.s3Api.enabled=true \
  --set "ingress.s3Api.hosts[0].host=s3.s4.example.com" \
  --set "ingress.s3Api.hosts[0].paths[0].path=/" \
  --set "ingress.s3Api.hosts[0].paths[0].pathType=Prefix"
```

With raw manifests, apply the provided S3 API Ingress:

```bash
kubectl apply -f kubernetes/s4-ingress-s3.yaml
```

> **Warning:** Exposing the S3 API externally has security implications. Ensure proper network policies are in place.

---

## Configuration Updates

### Update Credentials

With the built-in engine, a new Secret does not change the S3 key of an existing data volume: the engine keeps the
old one and the web UI gets `403` errors. The new key has to reach the pod first, and then be stored in the engine.

The commands assume the namespace `s4` and, for Helm, a release named `s4`: the Deployment is `s4`, and the Secret
that the chart or the raw manifests create is `s4-credentials`.

1. Read the new secret key into a variable, which keeps it out of your shell history:

   ```bash
   printf 'New secret key: '; IFS= read -rs NEW_SECRET; echo
   [ -n "$NEW_SECRET" ] || echo 'The key is empty: run this step again'
   ```

2. Update the Secret and roll out a new pod. Use the variant that matches your installation.

   Helm, with the Secret managed by the chart. The pod is rolled by the upgrade itself, because the Deployment has a
   checksum of the Secret. Keep `--reuse-values`: without it, `--set` options drop the values of earlier installs,
   such as the UI login. Set `--version` to the chart version you have installed:

   ```bash
   helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 \
     --reuse-values --set-literal s3.secretAccessKey="$NEW_SECRET"
   ```

   `--set-literal` needs Helm 3.12 or later. With an older Helm, replace that option with
   `--set-file s3.secretAccessKey=<(printf %s "$NEW_SECRET")`.

   Raw manifests, or Helm with `s3.existingSecret` (use the name of your Secret). The patch leaves the other entries
   of the Secret as they are. The chart does not roll the pod for a Secret that it does not manage, so restart it:

   ```bash
   kubectl patch secret s4-credentials -n s4 --type merge \
     -p "{\"data\":{\"AWS_SECRET_ACCESS_KEY\":\"$(printf %s "$NEW_SECRET" | base64 | tr -d '\n')\"}}"
   kubectl rollout restart deployment/s4 -n s4
   ```

3. Wait for the new pod:

   ```bash
   kubectl rollout status deployment/s4 -n s4
   ```

4. Store the key in the engine and, if that worked, restart once more. The command first compares the key of the pod
   with the one you typed, without printing either: in a pod that still has the old key, it would store that again.

   ```bash
   printf '%s\n' "$NEW_SECRET" | kubectl exec -i -n s4 deploy/s4 -c s4 -- sh -c '
     IFS= read -r new
     [ -n "$new" ] && [ "$new" = "$AWS_SECRET_ACCESS_KEY" ] ||
       { echo "no key typed, or this pod does not have it" >&2; exit 1; }
     rgw-standalone-admin -c /etc/ceph/ceph.conf user modify --uid s4admin \
       --access-key "$AWS_ACCESS_KEY_ID" --secret-key "$AWS_SECRET_ACCESS_KEY" >/dev/null 2>&1 && echo changed' &&
     kubectl rollout restart deployment/s4 -n s4
   ```

   If `changed` is not printed, the key was not changed. The running engine accepts the old key until the restart.

5. Only if you also changed the access key ID (in step 2, with `--set-literal s3.accessKeyId=...` or an
   `AWS_ACCESS_KEY_ID` entry in the patch): step 4 added a second key. Check that the new one works, then remove the old
   one, with its ID in place of `OLD_ACCESS_KEY_ID`:

   ```bash
   kubectl exec -n s4 deploy/s4 -c s4 -- sh -c 'rgw-standalone-admin -c /etc/ceph/ceph.conf key rm --uid s4admin \
     --key-type s3 --access-key OLD_ACCESS_KEY_ID >/dev/null 2>&1 && echo removed' &&
     kubectl rollout restart deployment/s4 -n s4
   ```

6. Check that the old key is refused. Wait for the pod, then type the old key (`s4secret` if you never set one). If
   you changed the access key ID, put the old ID in place of `$AWS_ACCESS_KEY_ID`:

   ```bash
   kubectl rollout status deployment/s4 -n s4
   printf 'Old secret key: '; IFS= read -rs OLD_SECRET; echo
   printf '%s\n' "$OLD_SECRET" | kubectl exec -i -n s4 deploy/s4 -c s4 -- sh -c '
     IFS= read -r old
     [ -n "$old" ] || { echo "no key typed" >&2; exit 1; }
     curl -s -o /dev/null -w "%{http_code}\n" --aws-sigv4 aws:amz:us-east-1:s3 \
       --user "$AWS_ACCESS_KEY_ID:$old" http://localhost:7480/'
   ```

   `403` means the old key is refused. `200` means it still works. `000` means the engine is not up yet.

7. Forget the variables:

   ```bash
   unset NEW_SECRET OLD_SECRET
   ```

### Update Configuration

```bash
# Helm: Upgrade with new values
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --set storage.maxFileSizeGB=50

# Raw manifests: Edit ConfigMap and restart
kubectl edit configmap s4-config
kubectl rollout restart deployment/s4
```

---

## Monitoring and Health Checks

### Pod Status

```bash
# Check pod status
kubectl get pods -l app.kubernetes.io/name=s4

# Describe pod
kubectl describe pod -l app.kubernetes.io/name=s4

# View pod logs
kubectl logs -l app.kubernetes.io/name=s4 -f

# Previous container logs (if restarted)
kubectl logs -l app.kubernetes.io/name=s4 --previous
```

### Health Checks

S4 includes readiness and liveness probes:

**Readiness Probe**:

- Endpoint: `GET /api/disclaimer`
- Initial Delay: 15s
- Period: 10s
- Purpose: Determines if pod is ready to receive traffic

**Liveness Probe**:

- Endpoint: `GET /api/disclaimer`
- Initial Delay: 60s
- Period: 30s
- Purpose: Restarts pod if unresponsive

---

## Backup and Restore

Bucket and object metadata is kept in `user.*` extended attributes of the files on the data volume. Back up and restore with GNU tar and `--xattrs --xattrs-include='user.*'`; a plain `tar` drops them. The S4 image has no `tar`, so `kubectl cp` does not work with the S4 pod. A helper pod mounts the data volume instead, with S4 scaled down: the databases are live files.

The examples use the namespace `s4`, the deployment `s4` and the PVC `s4-data`. On OpenShift, `oc` works in place of `kubectl`.

### Back Up the Data Volume

Save the helper pod as `s4-backup-pod.yaml.in`. It must run with the same user ID as S4, because the files are readable by their owner only:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: s4-backup
spec:
  restartPolicy: Never
  securityContext:
    runAsNonRoot: true
    runAsUser: S4_UID
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: backup
      image: docker.io/redhat/ubi9
      command: ['sleep', 'infinity']
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: [ALL]
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: s4-data
```

If you set `podSecurityContext.fsGroup` or other pod security settings for S4, add them here too.

```bash
NS=s4
BACKUP=s4-data-$(date +%Y%m%d-%H%M%S).tar.gz
S4_UID=$(kubectl exec -n $NS deploy/s4 -- id -u)
kubectl scale -n $NS deploy/s4 --replicas=0
if kubectl wait -n $NS --for=delete pod -l app.kubernetes.io/name=s4 --timeout=120s; then
  sed "s/S4_UID/$S4_UID/" s4-backup-pod.yaml.in | kubectl apply -n $NS -f -
  kubectl wait -n $NS --for=condition=Ready pod/s4-backup --timeout=300s

  if kubectl exec -n $NS s4-backup -- \
    tar --xattrs --xattrs-include='user.*' --exclude=./lost+found -czf - -C /data . > "$BACKUP"
  then echo "Backup written: $BACKUP"
  else echo "BACKUP FAILED: do not use $BACKUP" >&2; mv "$BACKUP" "$BACKUP.failed"
  fi

  kubectl delete pod -n $NS s4-backup
else
  echo "NO BACKUP MADE: the S4 pod is still running" >&2
fi

kubectl scale -n $NS deploy/s4 --replicas=1
```

[Check the backup](docker.md#check-the-backup) before you rely on it.

### Restore

Restore into a new installation whose PVC S4 has never started on, with the **same S3 keys** as the old one (they are stored on the volume):

- Helm: install with your old values and the release name `s4`, plus `--set replicaCount=0 --set initialBucket=''` (the bucket job cannot succeed without a running S4).
- Raw manifests: apply them with the old keys in `s4-secret.yaml` and `replicas: 0` in `s4-deployment.yaml`.

Use another namespace if you can. In the same one, you must `helm uninstall` first, **which deletes the PVC and its data**: check the backup before.

```bash
NS=s4
# Set the archive to restore
BACKUP=s4-data-20260101-120000.tar.gz
# On OpenShift, use the first number of the openshift.io/sa.scc.uid-range annotation of the namespace
S4_UID=1001
sed "s/S4_UID/$S4_UID/" s4-backup-pod.yaml.in | kubectl apply -n $NS -f -
kubectl wait -n $NS --for=condition=Ready pod/s4-backup --timeout=300s

if kubectl exec -n $NS s4-backup -- sh -c '[ -z "$(ls -A /data | grep -vx lost+found)" ]' &&
  kubectl exec -i -n $NS s4-backup -- \
    tar --xattrs --xattrs-include='user.*' --no-overwrite-dir -xpzf - -C /data < "$BACKUP"
then
  kubectl delete pod -n $NS s4-backup
  kubectl scale -n $NS deploy/s4 --replicas=1
else
  echo "RESTORE FAILED (or the volume is not empty): S4 stays at 0 replicas" >&2
fi
```

With Helm, add `--set replicaCount=1` to your next `helm upgrade`, or it may scale S4 back to 0.

`--no-overwrite-dir` stops `tar` from changing the volume's root directory, which the helper pod does not own. [Verify the restore](docker.md#verify-the-restore) through `kubectl port-forward -n s4 svc/s4 7480:7480`.

Backups made with a plain or `alpine` `tar` have no metadata: see [Backups Made With the Old Command](docker.md#backups-made-with-the-old-command).

### Volume Snapshots and Velero

A CSI volume snapshot copies the volume at block level, extended attributes included. Scale S4 to 0 before you take it. Velero's file system backup copies files instead, and may not keep extended attributes. Neither is tested with S4, so restore into a test namespace and verify before you rely on it.

```bash
# Install Velero: https://velero.io/docs/

# Backup S4 namespace
velero backup create s4-backup --include-namespaces s4

# Restore from backup
velero restore create --from-backup s4-backup
```

---

## Upgrading

### Helm Upgrade

```bash
# Update image version
helm upgrade s4 oci://quay.io/rh-aiservices-bu/s4-chart/s4 --version 0.6.0 -n s4 --set image.tag=<version>  # or rely on the chart's default (appVersion)

# Watch rollout
kubectl rollout status deployment/s4 -n s4

# Rollback if needed
helm rollback s4 1 -n s4
```

### Raw Manifest Upgrade

```bash
# Update image version
kubectl set image deployment/s4 s4=quay.io/rh-aiservices-bu/s4:0.6.0

# Watch rollout
kubectl rollout status deployment/s4

# Rollback if needed
kubectl rollout undo deployment/s4
```

---

## Troubleshooting

### Pod Not Starting

```bash
# Check pod status
kubectl describe pod -l app.kubernetes.io/name=s4

# Common issues:
# - ImagePullBackOff: Check image name and registry access
# - Pending: Check PVC status and node resources
# - CrashLoopBackOff: Check logs for errors
```

### PVC Not Binding

```bash
# Check PVC status
kubectl get pvc

# Check storage class
kubectl get storageclass

# Describe PVC for events
kubectl describe pvc s4-data
```

### Service Not Reachable

```bash
# Check service endpoints
kubectl get endpoints s4

# Test service from pod
kubectl run -it --rm debug --image=alpine --restart=Never -- sh
# Inside pod:
wget -O- http://s4:5000/
```

### Logs

```bash
# All logs
kubectl logs -l app.kubernetes.io/name=s4

# Follow logs
kubectl logs -l app.kubernetes.io/name=s4 -f

# Previous container logs
kubectl logs <pod-name> --previous
```

---

## Security

### Network Policies

```yaml
# network-policy.yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: s4-network-policy
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: s4
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: allowed-client
      ports:
        - protocol: TCP
          port: 5000
        - protocol: TCP
          port: 7480
```

### Pod Security

The deployment includes security context:

- `runAsNonRoot: true`
- `allowPrivilegeEscalation: false`
- Capabilities dropped
- Seccomp profile: RuntimeDefault

---

## Production Recommendations

### Resource Limits

Adjust based on workload:

```yaml
# Helm values
resources:
  requests:
    memory: '1Gi'
    cpu: '500m'
  limits:
    memory: '4Gi'
    cpu: '2000m'
```

### Pod Disruption Budget

```yaml
# pdb.yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: s4
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: s4
```

### Monitoring

See [Monitoring Guide](../operations/monitoring.md) for:

- Prometheus metrics
- Grafana dashboards
- Alerting rules

---

## Related Documentation

- [Helm Chart README](../../charts/s4/README.md) - Complete Helm values reference
- [Configuration Guide](./configuration.md) - Environment variables
- [OpenShift Deployment](./openshift.md) - OpenShift-specific deployment
- [Production Readiness](./production-readiness.md) - Production checklist
- [Monitoring](../operations/monitoring.md) - Monitoring setup
- [Troubleshooting](../operations/troubleshooting.md) - Common issues
