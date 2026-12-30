#!/usr/bin/env bash
# Shared zero-downtime Blue-Green deployment, health probe, and atomic filesystem helpers for Milo on GCP VM.
# Sourced by blue-green-reload.sh, deploy-release.sh, promote-staged-release.sh, and self-heal.sh.

MILO_SYSTEMCTL_CMD="${MILO_SYSTEMCTL_CMD:-systemctl}"
MILO_NGINX_CMD="${MILO_NGINX_CMD:-nginx}"
MILO_CURL_CMD="${MILO_CURL_CMD:-curl}"
MILO_UPSTREAM_INC="${MILO_UPSTREAM_INC:-/etc/nginx/conf.d/agy-upstream.inc}"
MILO_HEALTH_BASE_URL="${MILO_HEALTH_BASE_URL:-http://127.0.0.1}"

milo_log() {
  local prefix="$1"
  shift
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "[${prefix}] ${ts} $*"
}

milo_detect_active_port() {
  local upstream_inc="${1:-${MILO_UPSTREAM_INC}}"
  if [ -n "${MILO_CURRENT_PORT:-}" ]; then
    printf "%s" "$MILO_CURRENT_PORT"
    return 0
  fi
  local detected=""
  if [ -f "$upstream_inc" ]; then
    detected="$(grep -oE '900[12]' "$upstream_inc" 2>/dev/null | head -n1 || true)"
  fi
  printf "%s" "${detected:-9001}"
}

milo_other_port() {
  local port="$1"
  if [ "$port" = "9001" ]; then
    printf "9002"
  else
    printf "9001"
  fi
}

milo_slot_url() {
  local port="$1"
  local path="$2"
  printf "%s:%s%s" "${MILO_HEALTH_BASE_URL}" "${port}" "${path}"
}

milo_resolve_proxy_secret() {
  if [ -n "${MILO_PROXY_SECRET:-}" ]; then
    printf "%s" "$MILO_PROXY_SECRET"
    return 0
  fi
  if [ "${MILO_DISABLE_HOST_SECRET_DISCOVERY:-0}" = "1" ]; then
    return 0
  fi
  local secret_file="${MILO_PROXY_SECRET_FILE:-/etc/agy-daemon/proxy.secret}"
  if [ -r "$secret_file" ]; then
    local from_file
    from_file="$(tr -d '\r\n' < "$secret_file" 2>/dev/null || true)"
    if [ -n "$from_file" ]; then
      printf "%s" "$from_file"
      return 0
    fi
  fi
  local secret=""
  local candidates=(/etc/systemd/system/agy-daemon@.service /etc/systemd/system/agy-daemon@.service.d/*.conf)
  local existing=()
  local f
  for f in "${candidates[@]}"; do
    if [ -r "$f" ]; then
      existing+=("$f")
    fi
  done
  if [ "${#existing[@]}" -gt 0 ]; then
    secret="$(grep -hoE 'AGY_TRUSTED_PROXY_SECRET=[^[:space:]"'\'']+' "${existing[@]}" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  fi
  printf "%s" "$secret"
}

milo_query_task_counts() {
  local db_path="$1"
  if [ ! -f "$db_path" ]; then
    echo "0 0"
    return 0
  fi
  node --no-warnings -e '
    const fs = require("node:fs");
    const dbPath = process.argv[1];
    if (!fs.existsSync(dbPath)) { console.log("0 0"); process.exit(0); }
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 5000"); } catch {}
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type=\x27table\x27 AND name=\x27tasks\x27").get();
    if (!has) { db.close(); console.log("0 0"); process.exit(0); }
    const running = Number((db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status=\x27running\x27").get() || {}).cnt || 0);
    const queued = Number((db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE status=\x27queued\x27").get() || {}).cnt || 0);
    db.close();
    console.log(running + " " + queued);
  ' "$db_path"
}

milo_settle_task_counts() {
  local db_path="$1"
  local settle_sec="${2:-3}"
  local counts running queued
  counts="$(milo_query_task_counts "$db_path")"
  read -r running queued <<< "$counts"
  if [ "$running" -eq 0 ] && [ "$queued" -gt 0 ] && [ "$settle_sec" -gt 0 ]; then
    sleep "$settle_sec"
    counts="$(milo_query_task_counts "$db_path")"
    read -r running queued <<< "$counts"
  fi
  printf "%s %s\n" "$running" "$queued"
}

milo_fetch_slot_health() {
  local port="$1"
  local timeout_sec="${2:-3}"
  local url
  if [ -n "${MILO_HEALTH_URL:-}" ]; then
    url="$MILO_HEALTH_URL"
  else
    url="$(milo_slot_url "$port" "/internal/health")"
  fi
  "$MILO_CURL_CMD" -sf --max-time "$timeout_sec" "$url" 2>/dev/null || true
}

milo_probe_slot_health() {
  local port="$1"
  local timeout_sec="${2:-3}"
  local body
  body="$(milo_fetch_slot_health "$port" "$timeout_sec")"
  printf "%s" "$body" | grep -q '"status":"ok"'
}

milo_parse_vault_unlocked() {
  local health_json="${1:-}"
  if printf "%s" "$health_json" | grep -qE '"vaultUnlocked"[[:space:]]*:[[:space:]]*true'; then
    printf "true"
  elif printf "%s" "$health_json" | grep -qE '"vaultUnlocked"[[:space:]]*:[[:space:]]*false'; then
    printf "false"
  else
    printf "unknown"
  fi
}

milo_fetch_lifecycle_status() {
  local port="$1"
  local proxy_secret="$2"
  local timeout_sec="${3:-3}"
  if [ -z "$proxy_secret" ]; then
    return 0
  fi
  local url
  url="$(milo_slot_url "$port" "/internal/lifecycle/status")"
  "$MILO_CURL_CMD" -sf --max-time "$timeout_sec" \
    -H "x-proxy-secret: ${proxy_secret}" \
    "$url" 2>/dev/null || true
}

milo_resolve_vault_unlocked() {
  local port="$1"
  local proxy_secret="${2:-}"
  local health_json="${3:-}"
  local state
  state="$(milo_parse_vault_unlocked "$health_json")"
  if [ "$state" = "unknown" ] && [ -n "$proxy_secret" ]; then
    local lc_json
    lc_json="$(milo_fetch_lifecycle_status "$port" "$proxy_secret" 3)"
    state="$(milo_parse_vault_unlocked "$lc_json")"
  fi
  printf "%s" "$state"
}

milo_wait_slot_healthy() {
  local port="$1"
  local attempts="${2:-30}"
  local sleep_sec="${3:-0.5}"
  for _ in $(seq 1 "$attempts"); do
    if milo_probe_slot_health "$port" 3; then
      return 0
    fi
    sleep "$sleep_sec"
  done
  return 1
}

milo_slot_supports_handoff() {
  local port="$1"
  local proxy_secret="${2:-}"
  local graceful_flag="${3:-1}"
  if [ "$graceful_flag" != "1" ] || [ -z "$proxy_secret" ]; then
    return 1
  fi
  local body
  body="$(milo_fetch_slot_health "$port" 2)"
  printf "%s" "$body" | grep -q '"supportsVaultHandoff":true'
}

milo_slot_supports_lifecycle() {
  local port="$1"
  local proxy_secret="${2:-}"
  if [ -z "$proxy_secret" ]; then
    return 1
  fi
  local body
  body="$(milo_fetch_slot_health "$port" 2)"
  printf "%s" "$body" | grep -q '"supportsGracefulLifecycle":true'
}

milo_export_vault_handoff() {
  local port="$1"
  local proxy_secret="$2"
  if [ -z "$proxy_secret" ]; then
    return 1
  fi
  local url resp
  url="$(milo_slot_url "$port" "/internal/handoff/export")"
  resp="$("$MILO_CURL_CMD" -sf --max-time 5 -X POST \
    -H "x-proxy-secret: ${proxy_secret}" \
    "$url" 2>/dev/null || true)"
  if printf "%s" "$resp" | grep -q '"unlocked":true'; then
    printf "%s" "$resp"
    return 0
  fi
  return 1
}

milo_import_vault_handoff() {
  local port="$1"
  local proxy_secret="$2"
  local handoff_json="$3"
  local activate_flag="${4:-true}"
  if [ -z "$handoff_json" ] || [ -z "$proxy_secret" ]; then
    return 0
  fi
  local payload url
  if [ "$activate_flag" = "false" ]; then
    payload="$(printf "%s" "$handoff_json" | node -e '
      const raw = require("node:fs").readFileSync(0, "utf8");
      const obj = JSON.parse(raw);
      obj.activate = false;
      process.stdout.write(JSON.stringify(obj));
    ' 2>/dev/null || printf "%s" "$handoff_json")"
  else
    payload="$handoff_json"
  fi
  url="$(milo_slot_url "$port" "/internal/handoff/import")"
  printf "%s" "$payload" | "$MILO_CURL_CMD" -sf --max-time 5 -X POST \
    -H "content-type: application/json" \
    -H "x-proxy-secret: ${proxy_secret}" \
    --data-binary @- \
    "$url" 2>/dev/null | grep -q '"imported":true'
}

milo_drain_slot() {
  local port="$1"
  local proxy_secret="$2"
  local timeout_ms="${3:-15000}"
  if [ -z "$proxy_secret" ]; then
    return 1
  fi
  local url
  url="$(milo_slot_url "$port" "/internal/lifecycle/drain")"
  printf '{"timeoutMs":%s}' "$timeout_ms" | "$MILO_CURL_CMD" -sf --max-time 25 -X POST \
    -H "content-type: application/json" \
    -H "x-proxy-secret: ${proxy_secret}" \
    --data-binary @- \
    "$url" 2>/dev/null | grep -q '"drained":true'
}

milo_activate_slot() {
  local port="$1"
  local proxy_secret="$2"
  local retry_ms="${3:-5000}"
  local allow_idle="${4:-true}"
  if [ -z "$proxy_secret" ]; then
    return 1
  fi
  local url
  url="$(milo_slot_url "$port" "/internal/lifecycle/activate")"
  printf '{"allowIdleTakeover":%s,"retryMs":%s}' "$allow_idle" "$retry_ms" | "$MILO_CURL_CMD" -sf --max-time 15 -X POST \
    -H "content-type: application/json" \
    -H "x-proxy-secret: ${proxy_secret}" \
    --data-binary @- \
    "$url" 2>/dev/null | grep -q '"activated":true'
}

milo_apply_static_perms() {
  local target="$1"
  local skip_chown="${2:-0}"
  if [ "$skip_chown" != "1" ] && [ "$(id -u)" -eq 0 ]; then
    chown -R root:agy-daemon "$target"
  fi
  chmod -R a+rX,go-w "$target"
}

milo_atomic_copy_file() {
  local src="$1"
  local dst="$2"
  local mode="${3:-}"
  local tmp="${dst}.next.$$"
  cp -a "$src" "$tmp"
  if [ -n "$mode" ]; then
    chmod "$mode" "$tmp"
  fi
  mv -f "$tmp" "$dst"
}

milo_atomic_write_file() {
  local dst="$1"
  local content="$2"
  local mode="${3:-}"
  local tmp="${dst}.tmp.$"
  printf "%s\n" "$content" > "$tmp"
  if [ -n "$mode" ]; then
    chmod "$mode" "$tmp"
  fi
  mv -f "$tmp" "$dst"
}

milo_atomic_swap_dir() {
  local src_dir="$1"
  local dst_dir="$2"
  local skip_chown="${3:-0}"
  local tmp_dir="${dst_dir}.next.$$"
  rm -rf "$tmp_dir"
  mkdir -p "$tmp_dir"
  cp -a "${src_dir}/." "$tmp_dir/"
  milo_apply_static_perms "$tmp_dir" "$skip_chown"
  rm -rf "${dst_dir}.prev"
  if [ -e "$dst_dir" ]; then
    mv "$dst_dir" "${dst_dir}.prev"
  fi
  mv "$tmp_dir" "$dst_dir"
  rm -rf "${dst_dir}.prev"
}

milo_switch_nginx_upstream() {
  local target_port="$1"
  local upstream_inc="${2:-${MILO_UPSTREAM_INC}}"
  milo_atomic_write_file "$upstream_inc" "$(printf "server 127.0.0.1:%s;\n" "$target_port")"
  "$MILO_NGINX_CMD" -t >/dev/null
  "$MILO_SYSTEMCTL_CMD" reload nginx
}

milo_wait_service_inactive() {
  local unit="$1"
  local attempts="${2:-20}"
  local sleep_sec="${3:-0.25}"
  for _ in $(seq 1 "$attempts"); do
    if ! "$MILO_SYSTEMCTL_CMD" is-active --quiet "$unit" 2>/dev/null; then
      return 0
    fi
    sleep "$sleep_sec"
  done
  return 1
}
