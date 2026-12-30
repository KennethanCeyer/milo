#!/usr/bin/env bash
set -euo pipefail

# Self-healing watchdog for Milo daemon, Nginx mTLS proxy, and static mobile bundle.
# Invoked periodically by milo-watchdog.timer (every 60s).
#
# Safety invariants:
#   - Never interferes with an active Blue-Green deployment (non-blocking flock on .deploy.lock).
#   - Re-verifies active Nginx upstream port immediately before restarting a slot.
#   - Detects and safely cleans up duplicate inactive slots (split-brain) without losing running workers.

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

STATIC_DIR="${MILO_STATIC_DIR:-/var/lib/agy-daemon/mobile-dist}"
FALLBACK_DIR="${MILO_FALLBACK_DIR:-${OPT_DIR}/mobile-good}"
UPSTREAM_INC="${MILO_UPSTREAM_INC:-/etc/nginx/conf.d/agy-upstream.inc}"
JOBS_DIR="${MILO_JOBS_DIR:-/var/lib/agy-daemon/jobs}"
DEPLOY_LOCK="${MILO_DEPLOY_LOCK:-${OPT_DIR}/.deploy.lock}"
SKIP_CHOWN="${MILO_SKIP_CHOWN:-0}"
RETRY_SLEEP_SEC="${MILO_WATCHDOG_RETRY_SLEEP_SEC:-3}"
RECOVER_ATTEMPTS="${MILO_WATCHDOG_RECOVER_ATTEMPTS:-15}"
FAILOVER_ATTEMPTS="${MILO_WATCHDOG_FAILOVER_ATTEMPTS:-20}"
POLL_SLEEP_SEC="${MILO_WATCHDOG_POLL_SLEEP_SEC:-1}"
SKIP_DISK_CHECK="${MILO_SKIP_DISK_CHECK:-0}"

log() {
  milo_log "milo-self-heal" "$*"
}

# 0. Never interfere while a Blue-Green deploy holds .deploy.lock
if command -v flock >/dev/null 2>&1; then
  mkdir -p "$(dirname "$DEPLOY_LOCK")"
  exec 9>"$DEPLOY_LOCK"
  if ! flock -n 9; then
    log "Deploy lock ${DEPLOY_LOCK} is active; skipping watchdog run during Blue-Green deploy."
    exit 0
  fi
fi

# 1. Restore static mobile bundle if missing or damaged
if [ ! -f "${STATIC_DIR}/index.html" ] && [ -f "${FALLBACK_DIR}/index.html" ]; then
  log "WARNING: ${STATIC_DIR}/index.html missing; restoring atomically from ${FALLBACK_DIR}"
  milo_atomic_swap_dir "$FALLBACK_DIR" "$STATIC_DIR" "$SKIP_CHOWN"
  log "Restored ${STATIC_DIR} successfully."
fi

# 2. Ensure Nginx mTLS proxy is running
if ! "$MILO_SYSTEMCTL_CMD" is-active --quiet nginx.service; then
  log "WARNING: nginx is inactive; validating config and restarting"
  if "$MILO_NGINX_CMD" -t >/dev/null 2>&1; then
    "$MILO_SYSTEMCTL_CMD" restart nginx.service
    log "Restarted nginx successfully."
  fi
fi

PROXY_SECRET="$(milo_resolve_proxy_secret)"

# 3. Probe active daemon slot health; re-check active slot before restart or failover
ACTIVE_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
STANDBY_PORT="$(milo_other_port "$ACTIVE_PORT")"

if ! milo_probe_slot_health "$ACTIVE_PORT" 4; then
  sleep "$RETRY_SLEEP_SEC"
  # Re-verify active upstream right before acting in case upstream changed externally
  ACTIVE_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
  STANDBY_PORT="$(milo_other_port "$ACTIVE_PORT")"
  if ! milo_probe_slot_health "$ACTIVE_PORT" 4; then
    HANDOFF_JSON=""
    if [ -n "$PROXY_SECRET" ]; then
      if HANDOFF_JSON="$(milo_export_vault_handoff "$ACTIVE_PORT" "$PROXY_SECRET")"; then
        log "Captured AEAD-sealed RAM Vault handoff envelope from slot ${ACTIVE_PORT} before restart."
      else
        HANDOFF_JSON=""
        log "WARNING: Could not export RAM Vault handoff from slot ${ACTIVE_PORT} before restart (slot unreachable or vault already locked)."
      fi
    fi

    log "WARNING: Active slot ${ACTIVE_PORT} failed health check twice; restarting agy-daemon@${ACTIVE_PORT}"
    "$MILO_SYSTEMCTL_CMD" restart "agy-daemon@${ACTIVE_PORT}.service" || true
    if milo_wait_slot_healthy "$ACTIVE_PORT" "$RECOVER_ATTEMPTS" "$POLL_SLEEP_SEC"; then
      if [ -n "$PROXY_SECRET" ]; then
        if [ -n "$HANDOFF_JSON" ]; then
          if milo_import_vault_handoff "$ACTIVE_PORT" "$PROXY_SECRET" "$HANDOFF_JSON" "true"; then
            log "Restored RAM Vault unlock state into recovered slot ${ACTIVE_PORT} via handoff."
          else
            log "WARNING: Failed to import RAM Vault handoff into recovered slot ${ACTIVE_PORT}."
          fi
        fi
        milo_activate_slot "$ACTIVE_PORT" "$PROXY_SECRET" 3000 "true" || true
      fi
      HANDOFF_JSON=""
      RECOVERED_HEALTH="$(milo_fetch_slot_health "$ACTIVE_PORT" 3)"
      RECOVERED_VAULT_STATE="$(milo_resolve_vault_unlocked "$ACTIVE_PORT" "$PROXY_SECRET" "$RECOVERED_HEALTH")"
      if [ "$RECOVERED_VAULT_STATE" = "true" ]; then
        log "Active slot ${ACTIVE_PORT} recovered after restart (vaultUnlocked=true)."
      else
        log "WARNING: Active slot ${ACTIVE_PORT} recovered after restart with RAM Vault locked (vaultUnlocked=${RECOVERED_VAULT_STATE}); manual unlock required for vault-backed models."
      fi
    else
      log "ERROR: Active slot ${ACTIVE_PORT} did not recover; failing over to standby slot ${STANDBY_PORT}"
      if [ -z "$HANDOFF_JSON" ] && [ -n "$PROXY_SECRET" ]; then
        if HANDOFF_JSON="$(milo_export_vault_handoff "$ACTIVE_PORT" "$PROXY_SECRET")"; then
          log "Captured AEAD-sealed RAM Vault handoff envelope from slot ${ACTIVE_PORT} before failover."
        else
          HANDOFF_JSON=""
        fi
      fi
      "$MILO_SYSTEMCTL_CMD" enable --now "agy-daemon@${STANDBY_PORT}.service" || true
      "$MILO_SYSTEMCTL_CMD" restart "agy-daemon@${STANDBY_PORT}.service" || true
      if milo_wait_slot_healthy "$STANDBY_PORT" "$FAILOVER_ATTEMPTS" "$POLL_SLEEP_SEC"; then
        FAILOVER_IMPORTED=0
        if [ -n "$HANDOFF_JSON" ] && [ -n "$PROXY_SECRET" ]; then
          if milo_import_vault_handoff "$STANDBY_PORT" "$PROXY_SECRET" "$HANDOFF_JSON" "false"; then
            FAILOVER_IMPORTED=1
            log "Pre-loaded RAM Vault unlock state into failover slot ${STANDBY_PORT} via handoff."
          fi
        fi
        milo_switch_nginx_upstream "$STANDBY_PORT" "$UPSTREAM_INC"
        if [ -n "$PROXY_SECRET" ]; then
          milo_drain_slot "$ACTIVE_PORT" "$PROXY_SECRET" 10000 || true
        fi
        "$MILO_SYSTEMCTL_CMD" stop "agy-daemon@${ACTIVE_PORT}.service" || true
        "$MILO_SYSTEMCTL_CMD" disable "agy-daemon@${ACTIVE_PORT}.service" || true
        if [ -n "$PROXY_SECRET" ]; then
          if [ -n "$HANDOFF_JSON" ] && [ "$FAILOVER_IMPORTED" != "1" ]; then
            if milo_import_vault_handoff "$STANDBY_PORT" "$PROXY_SECRET" "$HANDOFF_JSON" "true"; then
              log "Restored RAM Vault unlock state into failover slot ${STANDBY_PORT} via handoff."
            else
              log "WARNING: Failed to import RAM Vault handoff into failover slot ${STANDBY_PORT}."
            fi
          fi
          milo_activate_slot "$STANDBY_PORT" "$PROXY_SECRET" 5000 "true" || true
        fi
        HANDOFF_JSON=""
        FAILOVER_HEALTH="$(milo_fetch_slot_health "$STANDBY_PORT" 3)"
        FAILOVER_VAULT_STATE="$(milo_resolve_vault_unlocked "$STANDBY_PORT" "$PROXY_SECRET" "$FAILOVER_HEALTH")"
        if [ "$FAILOVER_VAULT_STATE" = "true" ]; then
          log "Failover complete: live slot is now ${STANDBY_PORT} (vaultUnlocked=true)."
        else
          log "WARNING: Failover complete: live slot is now ${STANDBY_PORT} with RAM Vault locked (vaultUnlocked=${FAILOVER_VAULT_STATE}); manual unlock required for vault-backed models."
        fi
      else
        HANDOFF_JSON=""
      fi
    fi
  fi
fi

# 4. Split-brain defense: outside of a deployment, ensure inactive standby slot is not running alongside active slot
ACTIVE_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
STANDBY_PORT="$(milo_other_port "$ACTIVE_PORT")"
if "$MILO_SYSTEMCTL_CMD" is-active --quiet "agy-daemon@${STANDBY_PORT}.service" 2>/dev/null; then
  ACTIVE_HEALTH="$(milo_fetch_slot_health "$ACTIVE_PORT" 4)"
  if printf "%s" "$ACTIVE_HEALTH" | grep -q '"status":"ok"'; then
    log "WARNING: Split-brain detected — inactive slot ${STANDBY_PORT} is running alongside healthy active slot ${ACTIVE_PORT}."
    STANDBY_HEALTH="$(milo_fetch_slot_health "$STANDBY_PORT" 3)"
    STANDBY_ACTIVE_TASKS=0
    if [ -n "$STANDBY_HEALTH" ]; then
      STANDBY_ACTIVE_TASKS="$(printf "%s" "$STANDBY_HEALTH" | node -e '
        try {
          const obj = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          process.stdout.write(String(Number(obj.activeTasks || 0)));
        } catch {
          process.stdout.write("0");
        }
      ' 2>/dev/null || echo "0")"
    fi

    CAN_STOP_STANDBY=0
    if [ -n "$PROXY_SECRET" ]; then
      # If active slot vault is locked while standby holds an unlocked vault, rescue vault state before draining standby
      if [ "$(milo_resolve_vault_unlocked "$ACTIVE_PORT" "$PROXY_SECRET" "$ACTIVE_HEALTH")" = "false" ]; then
        if RESCUE_HANDOFF="$(milo_export_vault_handoff "$STANDBY_PORT" "$PROXY_SECRET")"; then
          milo_import_vault_handoff "$ACTIVE_PORT" "$PROXY_SECRET" "$RESCUE_HANDOFF" "false" || true
          RESCUE_HANDOFF=""
          log "Rescued RAM Vault unlock state from duplicate slot ${STANDBY_PORT} to active slot ${ACTIVE_PORT}."
        fi
      fi
      # Gracefully drain standby slot so any running worker cleanly checkpoints and releases lease before stopping
      if milo_drain_slot "$STANDBY_PORT" "$PROXY_SECRET" 15000; then
        log "Gracefully drained duplicate slot ${STANDBY_PORT} before stopping."
      fi
      CAN_STOP_STANDBY=1
    elif [ "$STANDBY_ACTIVE_TASKS" -eq 0 ]; then
      CAN_STOP_STANDBY=1
    else
      log "WARNING: Deferring split-brain cleanup of slot ${STANDBY_PORT} (${STANDBY_ACTIVE_TASKS} active task(s), proxy secret unavailable)."
    fi

    if [ "$CAN_STOP_STANDBY" -eq 1 ]; then
      "$MILO_SYSTEMCTL_CMD" stop "agy-daemon@${STANDBY_PORT}.service" || true
      "$MILO_SYSTEMCTL_CMD" disable "agy-daemon@${STANDBY_PORT}.service" || true
      milo_wait_service_inactive "agy-daemon@${STANDBY_PORT}.service" 20 0.25 || true
      if [ -n "$PROXY_SECRET" ]; then
        milo_activate_slot "$ACTIVE_PORT" "$PROXY_SECRET" 5000 "true" || true
      fi
      log "Split-brain cleanup complete: stopped duplicate slot ${STANDBY_PORT}; active slot ${ACTIVE_PORT} is sole owner."
    fi
  fi
fi

# 5. Prevent disk exhaustion (prune logs/old exited jobs if root disk >= 88%)
if [ "$SKIP_DISK_CHECK" != "1" ]; then
  DISK_PCT="$(df --output=pcent / | tail -n1 | tr -dc '0-9')"
  if [ -n "$DISK_PCT" ] && [ "$DISK_PCT" -ge 88 ]; then
    log "WARNING: Root disk usage at ${DISK_PCT}%; pruning old journal logs and finished background jobs"
    journalctl --vacuum-size=100M >/dev/null 2>&1 || true
    if [ -d "$JOBS_DIR" ]; then
      find "$JOBS_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null || true
    fi
  fi
fi
