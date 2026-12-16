#!/usr/bin/env bash
set -euo pipefail

# Zero-downtime Blue-Green reload script for Milo Daemon on GCP VM.
# Supports two safe modes:
#   1. Idle Blue-Green swap (RUNNING_COUNT == 0):
#      Exports AEAD-sealed RAM Vault handoff (if unlocked), starts standby slot (9001 <-> 9002),
#      verifies /internal/health, imports RAM Vault into standby slot, atomically swaps Nginx
#      upstream, reloads Nginx (0 dropped connections), then drains old slot.
#   2. Zero-loss Checkpoint-Resume + RAM Vault Handoff swap (RUNNING_COUNT > 0 when live slot
#      advertises supportsVaultHandoff=true and AGY_TRUSTED_PROXY_SECRET is available):
#      Exports AEAD-sealed RAM Vault envelope into RAM (never disk), sends SIGTERM to old slot so
#      beginGracefulDrain checkpoints all active tasks back to SQLite 'queued' with full turn
#      history, boots new slot, verifies /internal/health, imports RAM Vault envelope so tasks
#      immediately resume across all parallel slots, and atomically reloads Nginx.
#   3. Legacy fallback (RUNNING_COUNT > 0 and live slot lacks supportsVaultHandoff or
#      MILO_GRACEFUL_CHECKPOINT_SWAP=0): refuses swap (exit 2) unless MILO_FORCE_RELOAD=1.

DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
FORCE_RELOAD="${MILO_FORCE_RELOAD:-0}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"
GRACEFUL_CHECKPOINT_SWAP="${MILO_GRACEFUL_CHECKPOINT_SWAP:-1}"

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

resolve_proxy_secret() {
  if [ -n "${MILO_PROXY_SECRET:-}" ]; then
    printf "%s" "$MILO_PROXY_SECRET"
    return 0
  fi
  local secret=""
  secret="$(grep -hoE 'AGY_TRUSTED_PROXY_SECRET=[^[:space:]"'\'']+' \
    /etc/systemd/system/agy-daemon@.service \
    /etc/systemd/system/agy-daemon@.service.d/*.conf 2>/dev/null \
    | tail -n1 | cut -d= -f2- || true)"
  printf "%s" "$secret"
}

CURRENT_PORT="${MILO_CURRENT_PORT:-$(grep -oE '900[12]' /etc/nginx/conf.d/agy-upstream.inc 2>/dev/null | head -n1 || echo "9001")}"
if [ "$CURRENT_PORT" = "9001" ]; then
  NEXT_PORT="9002"
else
  NEXT_PORT="9001"
fi

PROXY_SECRET="$(resolve_proxy_secret)"
SUPPORTS_HANDOFF=0
if [ -n "$PROXY_SECRET" ]; then
  if curl -sf --max-time 2 "http://127.0.0.1:${CURRENT_PORT}/internal/health" 2>/dev/null | grep -q '"supportsVaultHandoff":true'; then
    SUPPORTS_HANDOFF=1
  fi
fi

CHECKPOINT_MODE=0
if [ "$FORCE_RELOAD" != "1" ]; then
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  if [ "$RUNNING_COUNT" -eq 0 ] && [ "$QUEUED_COUNT" -gt 0 ] && [ "$IDLE_SETTLE_SEC" -gt 0 ]; then
    sleep "$IDLE_SETTLE_SEC"
    read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  fi
  if [ "$RUNNING_COUNT" -gt 0 ]; then
    if [ "$GRACEFUL_CHECKPOINT_SWAP" = "1" ] && [ "$SUPPORTS_HANDOFF" = "1" ]; then
      CHECKPOINT_MODE=1
      echo "Zero-loss checkpoint-resume Blue-Green swap: ${RUNNING_COUNT} running (${QUEUED_COUNT} queued) with RAM Vault handoff."
    else
      echo "ABORT: Refusing Blue-Green slot swap while ${RUNNING_COUNT} task(s) are running (${QUEUED_COUNT} queued)." >&2
      echo "       Use deploy-release.sh to stage for zero-kill automatic promotion, or set MILO_FORCE_RELOAD=1." >&2
      exit 2
    fi
  fi
fi

# Export AEAD-sealed RAM Vault handoff envelope strictly in shell memory (never written to disk)
HANDOFF_JSON=""
if [ "$SUPPORTS_HANDOFF" = "1" ] && [ -n "$PROXY_SECRET" ]; then
  HANDOFF_JSON="$(curl -sf --max-time 5 -X POST \
    -H "x-proxy-secret: ${PROXY_SECRET}" \
    "http://127.0.0.1:${CURRENT_PORT}/internal/handoff/export" 2>/dev/null || true)"
  if printf "%s" "$HANDOFF_JSON" | grep -q '"unlocked":true'; then
    echo "Captured AEAD-sealed RAM Vault handoff envelope from slot ${CURRENT_PORT}."
  else
    HANDOFF_JSON=""
  fi
fi

import_vault_handoff() {
  local target_port="$1"
  if [ -z "$HANDOFF_JSON" ] || [ -z "$PROXY_SECRET" ]; then
    return 0
  fi
  if curl -sf --max-time 5 -X POST \
    -H "content-type: application/json" \
    -H "x-proxy-secret: ${PROXY_SECRET}" \
    --data-binary "$HANDOFF_JSON" \
    "http://127.0.0.1:${target_port}/internal/handoff/import" 2>/dev/null | grep -q '"imported":true'; then
    echo "Restored RAM Vault unlock state into slot ${target_port} (tasks auto-resuming)."
    return 0
  fi
  echo "WARNING: Failed to import RAM Vault handoff into slot ${target_port}." >&2
  return 1
}

wait_slot_healthy() {
  local port="$1"
  local i
  for i in $(seq 1 30); do
    if curl -sf --max-time 3 "http://127.0.0.1:${port}/internal/health" | grep -q '"status":"ok"'; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

echo "Zero-downtime deploy: active=${CURRENT_PORT} -> next=${NEXT_PORT} (checkpoint_mode=${CHECKPOINT_MODE})"

if [ "$CHECKPOINT_MODE" = "1" ]; then
  # Stop outgoing slot first so SIGTERM runs queue.beginGracefulDrain() and writes clean checkpoints
  # to SQLite before the new slot boots and claims checkpointed tasks (prevents dual-slot race).
  echo "Gracefully checkpointing active tasks on slot ${CURRENT_PORT}..."
  systemctl stop "agy-daemon@${CURRENT_PORT}.service" || true
fi

systemctl enable --now "agy-daemon@${NEXT_PORT}.service"
systemctl restart "agy-daemon@${NEXT_PORT}.service"

if ! wait_slot_healthy "$NEXT_PORT"; then
  echo "ERROR: Standby slot ${NEXT_PORT} failed health check; keeping ${CURRENT_PORT} live." >&2
  systemctl stop "agy-daemon@${NEXT_PORT}.service" || true
  if [ "$CHECKPOINT_MODE" = "1" ]; then
    systemctl start "agy-daemon@${CURRENT_PORT}.service" || true
    if wait_slot_healthy "$CURRENT_PORT"; then
      import_vault_handoff "$CURRENT_PORT" || true
    fi
  fi
  exit 1
fi

# Restore unlocked RAM Vault into the healthy new slot before switching traffic
import_vault_handoff "$NEXT_PORT" || true

# Atomic upstream swap + zero-downtime Nginx reload
printf "server 127.0.0.1:%s;\n" "$NEXT_PORT" > /etc/nginx/conf.d/agy-upstream.inc.tmp
mv /etc/nginx/conf.d/agy-upstream.inc.tmp /etc/nginx/conf.d/agy-upstream.inc
nginx -t
systemctl reload nginx

if [ "$CHECKPOINT_MODE" != "1" ]; then
  echo "Switched traffic to ${NEXT_PORT}. Gracefully draining old slot ${CURRENT_PORT}..."
  sleep 2
  if [ "$CURRENT_PORT" != "$NEXT_PORT" ]; then
    systemctl stop "agy-daemon@${CURRENT_PORT}.service" || true
    systemctl disable "agy-daemon@${CURRENT_PORT}.service" || true
  fi
else
  if [ "$CURRENT_PORT" != "$NEXT_PORT" ]; then
    systemctl disable "agy-daemon@${CURRENT_PORT}.service" || true
  fi
fi

# Clear in-memory handoff variable explicitly
HANDOFF_JSON=""

echo "Zero-downtime reload complete! Live slot: ${NEXT_PORT}"
