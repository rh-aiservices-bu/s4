#!/bin/bash
# S4 startup preflight: the data volume must support user.* extended attributes.
#
# RGW with the posix backend stores bucket metadata in extended attributes
# (user.X-RGW-POSIX-Bucket-Info, user.X-RGW-POSIX-Object-Type, ...). NFS- and
# SMB-backed storage classes usually refuse user.* writes; RGW then rolls the
# bucket back and the retried create returns a misleading
# "409 BucketAlreadyExists: Cannot modify existing bucket's zonegroup".
# Probing once at startup turns that into an explicit failure.
#
# Exit codes: 0 = probe passed (silent), or skipped by configuration, or
# setfattr unavailable (one warning); 1 = the volume cannot host S4.
set -eu

DATA_DIR=${DATA_DIR:-/var/lib/ceph/radosgw}
PROBE_DIR="$DATA_DIR/buckets"
# The probe lives under buckets/ -- the directory RGW actually stores bucket
# metadata in -- and mktemp gives it a unique, O_EXCL name, so a pre-planted
# symlink cannot redirect the probe's write (the old fixed
# "$DATA_DIR/.s4-xattr-probe" could be replaced with a symlink to a file this
# UID can write). Known limitation: entrypoint.sh:25 runs
# `mkdir -p "$DATA_DIR/buckets"` before this preflight (entrypoint.sh:30), so a
# pre-planted `buckets` symlink is still followed; the probe then tests the
# target RGW itself will use, which is the honest path.
PROBE=""
ATTR="user.s4.xattr.probe"
DOCS_URL="https://github.com/rh-aiservices-bu/s4/blob/main/docs/operations/troubleshooting.md"

if [ "${S4_SKIP_XATTR_CHECK:-0}" = "1" ]; then
  echo "[xattr-preflight] SKIPPED: S4_SKIP_XATTR_CHECK=1 (user.* xattr probe not run)" >&2
  exit 0
fi

if ! command -v setfattr >/dev/null 2>&1; then
  echo "[xattr-preflight] WARNING: setfattr is not installed; cannot verify that" \
       "$DATA_DIR supports user.* extended attributes. Continuing." >&2
  exit 0
fi

cleanup() {
  if [ -n "$PROBE" ]; then
    rm -f "$PROBE"
  fi
}
trap cleanup EXIT

fail() {
  cat >&2 <<EOF
[xattr-preflight] ERROR: the S4 data volume at $DATA_DIR does not support user.* extended attributes.
[xattr-preflight] $1

S4 requires a filesystem with user.* extended attribute support on that volume:
RGW (posix backend) keeps bucket metadata in attributes such as
user.X-RGW-POSIX-Bucket-Info, so without them no bucket can be created or read.

- NFS- and SMB/CIFS-backed storage classes usually do not support user.* xattrs
  and cannot host S4.
- Block-backed ReadWriteOnce classes (for example gp3-csi, thin-csi,
  ocs-storagecluster-ceph-rbd) do.

Check the storage class of the S4 PVC with:
  oc get pvc -n <namespace> s4-data -o custom-columns=NAME:.metadata.name,SC:.spec.storageClassName

See $DOCS_URL
To start anyway (not recommended: bucket creation will fail), set
S4_SKIP_XATTR_CHECK=1.
EOF
  exit 1
}

if ! { PROBE=$(mktemp "$PROBE_DIR/.s4-xattr-probe.XXXXXX"); } 2>/dev/null; then
  PROBE=""
  fail "Cannot create a probe file in $PROBE_DIR."
fi

if ! err=$(setfattr -n "$ATTR" -v 1 "$PROBE" 2>&1); then
  fail "Writing $ATTR on $PROBE failed: ${err:-setfattr exited non-zero}."
fi
