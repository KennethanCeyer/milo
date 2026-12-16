#!/usr/bin/env bash
set -euo pipefail

# Zero-downtime Blue-Green reload script for Antigravity Daemon on GCP VM.
# Starts standby slot (9001 <-> 9002), verifies /internal/health, atomically
# switches Nginx upstream, reloads Nginx (0 dropped connections), then drains old slot.
#
# Safety guard: refuses to swap slots while tasks have status='running' in SQLite
# unless MILO_FORCE_RELOAD=1, preventing in-flight prompts from being killed or
# clobbered by standby slot startup recovery.

DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
FORCE_RELOAD="${MILO_FORCE_RELOAD:-0}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"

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

if [ "$FORCE_RELOAD" != "1" ]; then
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  if [ "$RUNNING_COUNT" -eq 0 ] && [ "$QUEUED_COUNT" -gt 0 ] && [ "$IDLE_SETTLE_SEC" -gt 0 ]; then
    sleep "$IDLE_SETTLE_SEC"
    read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  fi
  if [ "$RUNNING_COUNT" -gt 0 ]; then
    echo "ABORT: Refusing Blue-Green slot swap while ${RUNNING_COUNT} task(s) are running (${QUEUED_COUNT} queued)." >&2
    echo "       Use deploy-release.sh to stage for zero-kill automatic promotion, or set MILO_FORCE_RELOAD=1." >&2
    exit 2
  fi
fi

CURRENT_PORT=$(grep -oE '900[12]' /etc/nginx/conf.d/agy-upstream.inc | head -n1 || echo "9001")
if [ "$CURRENT_PORT" = "9001" ]; then
  NEXT_PORT="9002"
else
  NEXT_PORT="9001"
fi

echo "Zero-downtime deploy: active=${CURRENT_PORT} -> next=${NEXT_PORT}"

systemctl enable --now "agy-daemon@${NEXT_PORT}.service"
systemctl restart "agy-daemon@${NEXT_PORT}.service"

# Wait for standby slot health check (verifies DB + static index.html availability)
READY=0
for i in $(seq 1 30); do
  if curl -sf --max-time 3 "http://127.0.0.1:${NEXT_PORT}/internal/health" | grep -q '"status":"ok"'; then
    READY=1
    break
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Standby slot ${NEXT_PORT} failed health check; keeping ${CURRENT_PORT} live."
  systemctl stop "agy-daemon@${NEXT_PORT}.service" || true
  exit 1
fi

# Atomic upstream swap + zero-downtime Nginx reload
printf "server 127.0.0.1:%s;\n" "$NEXT_PORT" > /etc/nginx/conf.d/agy-upstream.inc.tmp
mv /etc/nginx/conf.d/agy-upstream.inc.tmp /etc/nginx/conf.d/agy-upstream.inc
nginx -t
systemctl reload nginx

echo "Switched traffic to ${NEXT_PORT}. Gracefully draining old slot ${CURRENT_PORT}..."
sleep 2
if [ "$CURRENT_PORT" != "$NEXT_PORT" ]; then
  systemctl stop "agy-daemon@${CURRENT_PORT}.service" || true
  systemctl disable "agy-daemon@${CURRENT_PORT}.service" || true
fi

echo "Zero-downtime reload complete! Live slot: ${NEXT_PORT}"
