#!/usr/bin/env bash
set -euo pipefail

# Self-healing watchdog for Milo daemon, Nginx mTLS proxy, and static mobile bundle.
# Invoked periodically by milo-watchdog.timer (every 60s).

STATIC_DIR="/var/lib/agy-daemon/mobile-dist"
FALLBACK_DIR="/opt/antigravity-remote/mobile-good"
UPSTREAM_INC="/etc/nginx/conf.d/agy-upstream.inc"
JOBS_DIR="/var/lib/agy-daemon/jobs"

log() {
  echo "[milo-self-heal] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
}

# 1. Restore static mobile bundle if missing or damaged
if [ ! -f "${STATIC_DIR}/index.html" ] && [ -f "${FALLBACK_DIR}/index.html" ]; then
  log "WARNING: ${STATIC_DIR}/index.html missing; restoring atomically from ${FALLBACK_DIR}"
  TMP_DIR="${STATIC_DIR}.selfheal.$$"
  rm -rf "$TMP_DIR"
  mkdir -p "$TMP_DIR"
  cp -a "${FALLBACK_DIR}/." "$TMP_DIR/"
  chown -R root:agy-daemon "$TMP_DIR"
  chmod -R a+rX,go-w "$TMP_DIR"
  rm -rf "${STATIC_DIR}.damaged"
  [ -e "$STATIC_DIR" ] && mv "$STATIC_DIR" "${STATIC_DIR}.damaged" || true
  mv "$TMP_DIR" "$STATIC_DIR"
  rm -rf "${STATIC_DIR}.damaged"
  log "Restored ${STATIC_DIR} successfully."
fi

# 2. Ensure Nginx mTLS proxy is running
if ! systemctl is-active --quiet nginx.service; then
  log "WARNING: nginx is inactive; validating config and restarting"
  if nginx -t >/dev/null 2>&1; then
    systemctl restart nginx.service
    log "Restarted nginx successfully."
  fi
fi

# 3. Probe active daemon slot health; restart or fail over if degraded
ACTIVE_PORT=$(grep -oE '900[12]' "$UPSTREAM_INC" 2>/dev/null | head -n1 || echo "9001")
if [ "$ACTIVE_PORT" = "9001" ]; then
  STANDBY_PORT="9002"
else
  STANDBY_PORT="9001"
fi

probe_slot() {
  local port="$1"
  curl -sf --max-time 4 "http://127.0.0.1:${port}/internal/health" >/dev/null 2>&1
}

if ! probe_slot "$ACTIVE_PORT"; then
  sleep 3
  if ! probe_slot "$ACTIVE_PORT"; then
    log "WARNING: Active slot ${ACTIVE_PORT} failed health check twice; restarting agy-daemon@${ACTIVE_PORT}"
    systemctl restart "agy-daemon@${ACTIVE_PORT}.service" || true
    RECOVERED=0
    for _ in $(seq 1 15); do
      if probe_slot "$ACTIVE_PORT"; then
        RECOVERED=1
        break
      fi
      sleep 1
    done
    if [ "$RECOVERED" -eq 1 ]; then
      log "Active slot ${ACTIVE_PORT} recovered after restart."
    else
      log "ERROR: Active slot ${ACTIVE_PORT} did not recover; failing over to standby slot ${STANDBY_PORT}"
      systemctl enable --now "agy-daemon@${STANDBY_PORT}.service" || true
      systemctl restart "agy-daemon@${STANDBY_PORT}.service" || true
      for _ in $(seq 1 20); do
        if probe_slot "$STANDBY_PORT"; then
          printf "server 127.0.0.1:%s;\n" "$STANDBY_PORT" > "${UPSTREAM_INC}.tmp"
          mv "${UPSTREAM_INC}.tmp" "$UPSTREAM_INC"
          nginx -t && systemctl reload nginx
          systemctl stop "agy-daemon@${ACTIVE_PORT}.service" || true
          systemctl disable "agy-daemon@${ACTIVE_PORT}.service" || true
          log "Failover complete: live slot is now ${STANDBY_PORT}."
          break
        fi
        sleep 1
      done
    fi
  fi
fi

# 4. Prevent disk exhaustion (prune logs/old exited jobs if root disk >= 88%)
DISK_PCT=$(df --output=pcent / | tail -n1 | tr -dc '0-9')
if [ -n "$DISK_PCT" ] && [ "$DISK_PCT" -ge 88 ]; then
  log "WARNING: Root disk usage at ${DISK_PCT}%; pruning old journal logs and finished background jobs"
  journalctl --vacuum-size=100M >/dev/null 2>&1 || true
  if [ -d "$JOBS_DIR" ]; then
    find "$JOBS_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null || true
  fi
fi
