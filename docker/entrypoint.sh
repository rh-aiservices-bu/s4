#!/bin/bash
# S4 container entrypoint.
#
# The RGW base image is UBI 10 minimal and no longer ships supervisord (nor is
# EPEL available to install it), so this script provisions the S3 admin user and
# supervises the two long-running processes itself:
#
#   1. rgw-standalone     - Ceph RGW S3 API on port 7480
#   2. node               - Fastify backend + web UI on port 5000
#
# A service that keeps crashing is restarted a bounded number of times; once the
# budget is exhausted the script exits non-zero so the orchestrator restarts the
# container instead of leaving it half-up.
set -euo pipefail

CEPH_CONF=/etc/ceph/ceph.conf
DATA_DIR=/var/lib/ceph/radosgw
RGW_DAEMON=/usr/bin/rgw-standalone
RGW_ADMIN=/usr/bin/rgw-standalone-admin
NODE_BIN=/opt/node/bin/node
NODE_DIR=/opt/app-root/bin/s4/backend
MAX_RESTARTS=${S4_MAX_RESTARTS:-3}

# Ensure data directories exist (PVC mount may override Dockerfile-created dirs)
mkdir -p "$DATA_DIR/buckets" "$DATA_DIR/db/rgw_posix_lmdbs" /var/run/ceph

# Fail fast when the data volume cannot store RGW's extended attributes
# (bucket metadata lives in user.X-RGW-POSIX-* attributes; NFS/SMB-backed
# storage classes refuse them). See docs/operations/troubleshooting.md.
DATA_DIR="$DATA_DIR" bash /usr/local/bin/s4-xattr-preflight.sh

# Repair the RGW user DB if the access-key join table exists with a stale
# schema. Older rgw builds created that table with different columns; rgw only
# CREATEs missing tables at startup and never alters existing ones, so a stale
# schema permanently breaks S3 auth (PrepareGetUser: "no such column:
# AccessKeyID" -> 403 InvalidAccessKeyId on every request). Drop the stale
# table, recreate it with the expected columns, and restore the access-key row
# (rgw never re-inserts it for an already-existing user).
#
# The DB path depends on rgw_posix_userdb_dir: unset (S4 default) -> volume
# root; set -> <dir>/dbstore-default_ns.db. Repair whichever exists.
USERDB_CANDIDATES=("$DATA_DIR/dbstore-default_ns.db" "$DATA_DIR/db/userdb/dbstore-default_ns.db")
USER_DB=""
for candidate in "${USERDB_CANDIDATES[@]}"; do
  if [ -f "$candidate" ]; then
    USER_DB="$candidate"
    break
  fi
done
if [ -n "$USER_DB" ]; then
  python3 - "$USER_DB" \
      "${AWS_ACCESS_KEY_ID:-s4admin}" <<'PYEOF' || true
import sqlite3
import sys

db, access_key = sys.argv[1:]
con = sqlite3.connect(db)
cur = con.cursor()
tables = [r[0] for r in cur.execute(
    "SELECT name FROM sqlite_master WHERE type='table'")]
if "" in tables:
    cols = sorted(r[1] for r in cur.execute('PRAGMA table_info("")'))
    if cols != ["AccessKeyID", "UserID"]:
        cur.execute('DROP TABLE ""')
        cur.execute(
            'CREATE TABLE "" (AccessKeyID TEXT NOT NULL, '
            "UserID TEXT NOT NULL, PRIMARY KEY (AccessKeyID))")
        # Restore the key row for the user that owns an access key blob.
        owner = cur.execute(
            "SELECT UserID FROM 'dbstore-default_ns_user_table' "
            "WHERE AccessKeys IS NOT NULL LIMIT 1").fetchone()
        if owner:
            cur.execute('INSERT OR REPLACE INTO "" (AccessKeyID, UserID) '
                        "VALUES (?, ?)", (access_key, owner[0]))
        con.commit()
con.close()
PYEOF
fi

# Create the initial RGW user. An existing user is left as it is, keys included.
#
# On success the tool prints the user as JSON on stdout, secret key included, and
# its log on stderr grows with the debug settings, so neither is forwarded: one
# line reports the outcome. A failure does not stop the start.
create_s3_user() {
  local secret="${AWS_SECRET_ACCESS_KEY:-s4secret}" errors reason rc=0

  # Keeps stderr and discards stdout. Only errors go to stderr: other log lines
  # would land in the middle of the tool's own message. The options go in front of
  # CEPH_ARGS, because on the command line a bad CEPH_ARGS value gets them refused
  errors=$(CEPH_ARGS="--log-to-stderr=false --err-to-stderr=true ${CEPH_ARGS:-}" "$RGW_ADMIN" -c "$CEPH_CONF" user create \
    --uid s4admin \
    --display-name "S4 Admin" \
    --access-key "${AWS_ACCESS_KEY_ID:-s4admin}" \
    --secret-key "$secret" 2>&1 >/dev/null) || rc=$?

  if ((rc == 0)); then
    echo "[entrypoint] created S3 user s4admin"
    return
  fi

  # Status 17 (EEXIST): the user is there. A key held by another user gives another
  # status.
  if ((rc == 17)); then
    echo "[entrypoint] S3 user s4admin already exists; its keys are left unchanged"
    return
  fi

  # Only the tool's own error message, never the rest of its log
  reason=$(grep -aE "^(could not |couldn't |ERROR: |global_init: )| -1 ERROR: " <<<"$errors" |
    sed 's/^.* -1 ERROR: /ERROR: /; s/[0-9]\{4\}-[0-9][0-9]-[0-9][0-9]T.*//' | paste -sd ';') || true
  reason=${reason:-no error message}
  echo "[entrypoint] could not create S3 user s4admin (exit status ${rc}): ${reason//"$secret"/***}" >&2
}
create_s3_user

# Run one service in a restart loop. Signals are forwarded to the current child
# so that `docker stop` / pod termination shuts both services down cleanly.
supervise() {
  local name="$1" workdir="$2"
  shift 2
  local restarts=0 pid="" rc

  trap 'if [[ -n "$pid" ]]; then kill -TERM "$pid" 2>/dev/null || true; fi; exit 0' TERM INT

  while true; do
    (cd "$workdir" && exec "$@") &
    pid=$!
    echo "[entrypoint] started ${name} (pid ${pid})"

    wait "$pid" && rc=0 || rc=$?

    # Clean exit or termination by signal: stop supervising, do not restart.
    if [[ $rc -eq 0 || $rc -eq 130 || $rc -eq 143 ]]; then
      echo "[entrypoint] ${name} exited with status ${rc}"
      return 0
    fi

    restarts=$((restarts + 1))
    if ((restarts > MAX_RESTARTS)); then
      echo "[entrypoint] ${name} failed ${restarts} times; giving up" >&2
      return "$rc"
    fi

    echo "[entrypoint] ${name} crashed (status ${rc}); restarting (${restarts}/${MAX_RESTARTS})" >&2
    sleep 2
  done
}

supervise rgw / \
  "$RGW_DAEMON" \
  -c "$CEPH_CONF" \
  --cluster ceph \
  --default-log-to-stderr=true \
  --err-to-stderr=true \
  --default-log-to-file=false \
  --foreground \
  -n client.rgw \
  --no-mon-config \
  --rgw-frontends "beast port=7480" &
RGW_SUPERVISOR=$!

supervise nodejs "$NODE_DIR" \
  "$NODE_BIN" dist/server.js &
NODE_SUPERVISOR=$!

# The first service to give up takes the container down with it.
trap 'kill -TERM "$RGW_SUPERVISOR" "$NODE_SUPERVISOR" 2>/dev/null || true; wait || true; exit 0' TERM INT

wait -n "$RGW_SUPERVISOR" "$NODE_SUPERVISOR" && rc=0 || rc=$?
echo "[entrypoint] a service stopped (status ${rc}); stopping the other" >&2
kill -TERM "$RGW_SUPERVISOR" "$NODE_SUPERVISOR" 2>/dev/null || true
wait
exit "$rc"
