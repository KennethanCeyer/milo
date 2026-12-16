#!/usr/bin/env bash
set -euo pipefail

# Timer-driven zero-kill promoter for staged Milo releases.
# Checks /opt/antigravity-remote/.staged-release/ and promotes it via deploy-release.sh
# only when zero tasks are currently running in daemon.sqlite.

OPT_DIR="${MILO_OPT_DIR:-/opt/antigravity-remote}"
STAGED_DIR="${MILO_STAGED_DIR:-${OPT_DIR}/.staged-release}"
DEPLOY_CMD="${MILO_DEPLOY_CMD:-${OPT_DIR}/infra/deploy-release.sh}"
DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"

ARCHIVE="${STAGED_DIR}/milo-update.tar.gz"
CHECKSUM="${STAGED_DIR}/milo-update.tar.gz.sha256"
COMMIT_FILE="${STAGED_DIR}/commit.txt"

if [ ! -f "$ARCHIVE" ]; then
  exit 0
fi

query_task_counts() {
  if [ ! -f "$DB_PATH" ]; then
    echo "0 0"
    return 0
  fi
  node --no-warnings -e '
    const fs = require("node:fs");
    const dbPath = process.argv[1];
    if (!fs.existsSync(dbPath)) { console.log("0 0"); process.exit(0); }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type=\x27table\x27 AND name=\x27tasks\x27").get();
    if (!has) { db.close(); console.log("0 0"); process.exit(0); }
    const running = Number((db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status=\x27running\x27").get() || {}).cnt || 0);
    const queued = Number((db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status=\x27queued\x27").get() || {}).cnt || 0);
    db.close();
    console.log(running + " " + queued);
  ' "$DB_PATH"
}

read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
if [ "$RUNNING_COUNT" -eq 0 ] && [ "$QUEUED_COUNT" -gt 0 ] && [ "$IDLE_SETTLE_SEC" -gt 0 ]; then
  sleep "$IDLE_SETTLE_SEC"
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
fi

if [ "$RUNNING_COUNT" -gt 0 ]; then
  exit 0
fi

COMMIT_SHA="unknown"
if [ -f "$COMMIT_FILE" ]; then
  COMMIT_SHA="$(tr -d '\r\n' < "$COMMIT_FILE")"
fi

echo "[milo-staged-reload] Daemon idle; promoting staged release (commit=${COMMIT_SHA})..."
exec bash "$DEPLOY_CMD" "$ARCHIVE" "$CHECKSUM" "$COMMIT_SHA"
