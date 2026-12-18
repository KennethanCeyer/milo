#!/usr/bin/env bash
set -euo pipefail

# Zero-downtime, zero-502 Blue-Green reload script for Milo Daemon on GCP VM.
#
# Cutover sequence (both idle and active-task checkpoint modes):
#   1. Acquire .deploy.lock (if not already held by parent deploy-release.sh) so watchdog never races.
#   2. Export AEAD-sealed RAM Vault handoff envelope from CURRENT_PORT into shell memory (never disk).
#   3. Boot NEXT_PORT FIRST in automatic standby mode (CURRENT_PORT still holds SQLite worker lease,
#      so NEXT_PORT serves HTTP/SSE without touching CURRENT_PORT's running tasks).
#   4. Verify NEXT_PORT /internal/health (on failure, abort cleanly — CURRENT_PORT was never stopped).
#   5. Pre-import RAM Vault into standby NEXT_PORT with activate=false (zero vault-locked UI flicker).
#   6. Atomically swap Nginx upstream to NEXT_PORT and reload Nginx (ZERO 502 Bad Gateway window).
#   7. Gracefully drain CURRENT_PORT (/internal/lifecycle/drain -> scoped checkpoint + process-group
#      cleanup + worker lease release) and stop/disable CURRENT_PORT.
#   8. Activate NEXT_PORT (/internal/lifecycle/activate) so it acquires the SQLite worker lease and
#      immediately resumes all checkpointed and queued tasks across parallel slots.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPT_DIR="${MILO_OPT_DIR:-/opt/antigravity-remote}"

# shellcheck source=infra/gcp/common.sh
if [ -f "${SCRIPT_DIR}/common.sh" ]; then
  source "${SCRIPT_DIR}/common.sh"
elif [ -f "${OPT_DIR}/infra/common.sh" ]; then
  source "${OPT_DIR}/infra/common.sh"
else
  echo "ERROR: Missing Milo infra helper library common.sh" >&2
  exit 1
fi

DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
DATA_DIR="${MILO_DATA_DIR:-$(dirname "$DB_PATH")}"
UPSTREAM_INC="${MILO_UPSTREAM_INC:-/etc/nginx/conf.d/agy-upstream.inc}"
DEPLOY_LOCK="${MILO_DEPLOY_LOCK:-${OPT_DIR}/.deploy.lock}"
FORCE_RELOAD="${MILO_FORCE_RELOAD:-0}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"
GRACEFUL_CHECKPOINT_SWAP="${MILO_GRACEFUL_CHECKPOINT_SWAP:-1}"
HEALTH_ATTEMPTS="${MILO_HEALTH_ATTEMPTS:-30}"
HEALTH_SLEEP_SEC="${MILO_HEALTH_SLEEP_SEC:-0.5}"

log() {
  milo_log "milo-blue-green" "$*"
}

# Serialize standalone invocations against self-heal.sh and concurrent deploys
if [ "${MILO_DEPLOY_LOCK_HELD:-0}" != "1" ] && command -v flock >/dev/null 2>&1; then
  mkdir -p "$(dirname "$DEPLOY_LOCK")"
  exec 9>"$DEPLOY_LOCK"
  if ! flock -w 120 9; then
    echo "ERROR: Timed out waiting for deploy lock ${DEPLOY_LOCK}" >&2
    exit 1
  fi
  export MILO_DEPLOY_LOCK_HELD=1
fi

CURRENT_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
NEXT_PORT="$(milo_other_port "$CURRENT_PORT")"
PROXY_SECRET="$(milo_resolve_proxy_secret)"

SUPPORTS_HANDOFF=0
if milo_slot_supports_handoff "$CURRENT_PORT" "$PROXY_SECRET" "$GRACEFUL_CHECKPOINT_SWAP"; then
  SUPPORTS_HANDOFF=1
fi

CHECKPOINT_MODE=0
if [ "$FORCE_RELOAD" != "1" ]; then
  COUNTS="$(milo_settle_task_counts "$DB_PATH" "$IDLE_SETTLE_SEC")"
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$COUNTS"
  if [ "$RUNNING_COUNT" -gt 0 ]; then
    if [ "$GRACEFUL_CHECKPOINT_SWAP" = "1" ] && [ "$SUPPORTS_HANDOFF" = "1" ]; then
      CHECKPOINT_MODE=1
      log "Zero-502 checkpoint-resume Blue-Green swap: ${RUNNING_COUNT} running (${QUEUED_COUNT} queued) with RAM Vault handoff."
    else
      echo "ABORT: Refusing Blue-Green slot swap while ${RUNNING_COUNT} task(s) are running (${QUEUED_COUNT} queued)." >&2
      echo "       Use deploy-release.sh to stage for zero-kill automatic promotion, or set MILO_FORCE_RELOAD=1." >&2
      exit 2
    fi
  fi
fi

# 1. Export AEAD-sealed RAM Vault handoff envelope strictly in shell memory (never written to disk)
HANDOFF_JSON=""
if [ "$SUPPORTS_HANDOFF" = "1" ] && [ -n "$PROXY_SECRET" ]; then
  if HANDOFF_JSON="$(milo_export_vault_handoff "$CURRENT_PORT" "$PROXY_SECRET")"; then
    log "Captured AEAD-sealed RAM Vault handoff envelope from slot ${CURRENT_PORT}."
  else
    HANDOFF_JSON=""
  fi
fi

log "Zero-502 Blue-Green deploy: active=${CURRENT_PORT} -> standby=${NEXT_PORT} (checkpoint_mode=${CHECKPOINT_MODE})"

# 2. Boot NEXT_PORT FIRST in guaranteed standby mode (both via SQLite worker lease AND a one-shot
#    boot flag for rolling upgrades from older daemons that did not write worker_leases yet).
STANDBY_BOOT_FLAG="${DATA_DIR}/.standby-boot-${NEXT_PORT}"
cleanup_standby_flag() {
  rm -f "$STANDBY_BOOT_FLAG" 2>/dev/null || true
}
trap cleanup_standby_flag EXIT
if [ -d "$DATA_DIR" ]; then
  : > "$STANDBY_BOOT_FLAG" 2>/dev/null || true
  chmod 644 "$STANDBY_BOOT_FLAG" 2>/dev/null || true
fi

"$MILO_SYSTEMCTL_CMD" enable --now "agy-daemon@${NEXT_PORT}.service"
"$MILO_SYSTEMCTL_CMD" restart "agy-daemon@${NEXT_PORT}.service"

if ! milo_wait_slot_healthy "$NEXT_PORT" "$HEALTH_ATTEMPTS" "$HEALTH_SLEEP_SEC"; then
  echo "ERROR: Standby slot ${NEXT_PORT} failed health check; keeping ${CURRENT_PORT} live (zero downtime)." >&2
  cleanup_standby_flag
  "$MILO_SYSTEMCTL_CMD" stop "agy-daemon@${NEXT_PORT}.service" || true
  "$MILO_SYSTEMCTL_CMD" disable "agy-daemon@${NEXT_PORT}.service" || true
  HANDOFF_JSON=""
  exit 1
fi
cleanup_standby_flag

# 3. Pre-import RAM Vault into standby NEXT_PORT (activate=false) when supported so UI never flashes locked
PRE_IMPORTED=0
NEXT_SUPPORTS_LIFECYCLE=0
if milo_slot_supports_lifecycle "$NEXT_PORT" "$PROXY_SECRET"; then
  NEXT_SUPPORTS_LIFECYCLE=1
fi

if [ -n "$HANDOFF_JSON" ] && [ "$NEXT_SUPPORTS_LIFECYCLE" = "1" ]; then
  if milo_import_vault_handoff "$NEXT_PORT" "$PROXY_SECRET" "$HANDOFF_JSON" "false"; then
    PRE_IMPORTED=1
    log "Pre-loaded RAM Vault into standby slot ${NEXT_PORT} (workers paused until cutover drain completes)."
  else
    log "WARNING: Pre-import into standby slot ${NEXT_PORT} failed; will retry during activation."
  fi
fi

# 4. Atomic Nginx upstream swap + zero-downtime reload BEFORE stopping CURRENT_PORT (eliminates 502 gap)
if ! milo_switch_nginx_upstream "$NEXT_PORT" "$UPSTREAM_INC"; then
  echo "ERROR: Nginx upstream switch to ${NEXT_PORT} failed; restoring ${CURRENT_PORT} and aborting." >&2
  milo_atomic_write_file "$UPSTREAM_INC" "$(printf "server 127.0.0.1:%s;\n" "$CURRENT_PORT")" || true
  "$MILO_SYSTEMCTL_CMD" stop "agy-daemon@${NEXT_PORT}.service" || true
  "$MILO_SYSTEMCTL_CMD" disable "agy-daemon@${NEXT_PORT}.service" || true
  HANDOFF_JSON=""
  exit 1
fi
log "Switched Nginx traffic cleanly to ${NEXT_PORT} (0 dropped connections)."

# 5. Gracefully drain outgoing slot CURRENT_PORT, release its worker lease, and stop/disable it
if [ "$CURRENT_PORT" != "$NEXT_PORT" ]; then
  if [ -n "$PROXY_SECRET" ] && milo_drain_slot "$CURRENT_PORT" "$PROXY_SECRET" 15000; then
    log "Gracefully drained slot ${CURRENT_PORT} via /internal/lifecycle/drain (checkpoints persisted, lease released)."
  else
    log "Draining slot ${CURRENT_PORT} via SIGTERM (legacy fallback)..."
  fi
  "$MILO_SYSTEMCTL_CMD" stop "agy-daemon@${CURRENT_PORT}.service" || true
  "$MILO_SYSTEMCTL_CMD" disable "agy-daemon@${CURRENT_PORT}.service" || true
  milo_wait_service_inactive "agy-daemon@${CURRENT_PORT}.service" 20 0.25 || true
fi

# 6. Complete RAM Vault handoff (if not pre-imported) and promote NEXT_PORT from standby -> active
if [ -n "$HANDOFF_JSON" ] && [ "$PRE_IMPORTED" != "1" ]; then
  if milo_import_vault_handoff "$NEXT_PORT" "$PROXY_SECRET" "$HANDOFF_JSON" "true"; then
    log "Restored RAM Vault unlock state into slot ${NEXT_PORT}."
  else
    log "WARNING: Failed to import RAM Vault handoff into slot ${NEXT_PORT}."
  fi
fi

if [ -n "$PROXY_SECRET" ] && [ "$NEXT_SUPPORTS_LIFECYCLE" = "1" ]; then
  if milo_activate_slot "$NEXT_PORT" "$PROXY_SECRET" 5000 "true"; then
    log "Activated worker lease on slot ${NEXT_PORT} (checkpointed and queued tasks resuming)."
  else
    echo "WARNING: /internal/lifecycle/activate did not confirm activation on slot ${NEXT_PORT}." >&2
  fi
fi

# Clear in-memory handoff variable explicitly
HANDOFF_JSON=""

log "Zero-502 Blue-Green reload complete! Live slot: ${NEXT_PORT}"
