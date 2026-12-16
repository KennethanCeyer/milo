#!/usr/bin/env bash
set -euo pipefail

# Atomic release installer with SHA-256 verification, active-task-safe staging,
# Blue-Green reload, automatic rollback on health-check failure, and fallback refresh.
#
# Usage:
#   deploy-release.sh <archive.tar.gz> [checksum.sha256] [commit-sha]
#
# Environment overrides (primarily for automated tests):
#   MILO_OPT_DIR         (default: /opt/antigravity-remote)
#   MILO_STATIC_DIR      (default: /var/lib/agy-daemon/mobile-dist)
#   MILO_FALLBACK_DIR    (default: /opt/antigravity-remote/mobile-good)
#   MILO_RELOAD_CMD      (default: /opt/antigravity-remote/infra/blue-green-reload.sh)
#   MILO_DB_PATH         (default: /var/lib/agy-daemon/daemon.sqlite)
#   MILO_STAGED_DIR      (default: /opt/antigravity-remote/.staged-release)
#   MILO_FORCE_RELOAD             (default: 0; set to 1 to bypass active-task deferral)
#   MILO_GRACEFUL_CHECKPOINT_SWAP (default: 1; use checkpoint-resume + RAM vault handoff when live slot supports it)
#   MILO_IDLE_SETTLE_SEC          (default: 3; settle wait when running=0 & queued>0)
#   MILO_SKIP_CHOWN               (default: 0; set to 1 in non-root unit tests)
#   MILO_SKIP_NPM_INSTALL         (default: 0; set to 1 to skip daemon npm install in unit tests)
#   MILO_NPM_CMD                  (default: npm; override for testing dependency sync)

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <archive.tar.gz> [checksum.sha256] [commit-sha]" >&2
  exit 2
fi

ARCHIVE_PATH="$1"
CHECKSUM_PATH="${2:-}"
COMMIT_SHA="${3:-unknown}"

OPT_DIR="${MILO_OPT_DIR:-/opt/antigravity-remote}"
STATIC_DIR="${MILO_STATIC_DIR:-/var/lib/agy-daemon/mobile-dist}"
FALLBACK_DIR="${MILO_FALLBACK_DIR:-${OPT_DIR}/mobile-good}"
RELOAD_CMD="${MILO_RELOAD_CMD:-${OPT_DIR}/infra/blue-green-reload.sh}"
DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
STAGED_DIR="${MILO_STAGED_DIR:-${OPT_DIR}/.staged-release}"
FORCE_RELOAD="${MILO_FORCE_RELOAD:-0}"
GRACEFUL_CHECKPOINT_SWAP="${MILO_GRACEFUL_CHECKPOINT_SWAP:-1}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"
SKIP_CHOWN="${MILO_SKIP_CHOWN:-0}"
SKIP_NPM_INSTALL="${MILO_SKIP_NPM_INSTALL:-0}"
NPM_CMD="${MILO_NPM_CMD:-npm}"

log() {
  echo "[milo-deploy-release] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
}

apply_static_perms() {
  local target="$1"
  if [ "$SKIP_CHOWN" != "1" ] && [ "$(id -u)" -eq 0 ]; then
    chown -R root:agy-daemon "$target"
  fi
  chmod -R a+rX,go-w "$target"
}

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

if [ ! -f "$ARCHIVE_PATH" ]; then
  echo "ERROR: Release archive not found: ${ARCHIVE_PATH}" >&2
  exit 1
fi

# 1. Verify SHA-256 checksum if provided
ACTUAL_SHA="$(sha256sum "$ARCHIVE_PATH" | awk '{print $1}')"
if [ -n "$CHECKSUM_PATH" ]; then
  if [ ! -f "$CHECKSUM_PATH" ]; then
    echo "ERROR: Checksum file not found: ${CHECKSUM_PATH}" >&2
    exit 1
  fi
  EXPECTED_SHA="$(awk '{print $1}' "$CHECKSUM_PATH" | head -n1)"
  if [ -z "$EXPECTED_SHA" ] || [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
    echo "ERROR: SHA-256 mismatch for ${ARCHIVE_PATH} (expected=${EXPECTED_SHA}, actual=${ACTUAL_SHA})" >&2
    exit 1
  fi
  log "Verified archive SHA-256: ${ACTUAL_SHA}"
fi

# 2. Extract and validate bundle contents before acquiring deploy lock or mutating live state
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/milo-release.XXXXXX")"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

tar -xzf "$ARCHIVE_PATH" -C "$STAGE_DIR"

for req in \
  "${STAGE_DIR}/server/dist/milo-server" \
  "${STAGE_DIR}/daemon/dist/index.js" \
  "${STAGE_DIR}/mobile/dist/index.html"; do
  if [ ! -f "$req" ]; then
    echo "ERROR: Release archive missing required file: ${req#"${STAGE_DIR}/"}" >&2
    exit 1
  fi
done

mkdir -p "$OPT_DIR" "${OPT_DIR}/server/dist" "${OPT_DIR}/daemon" "${OPT_DIR}/infra" "$STATIC_DIR" "$FALLBACK_DIR"

# 3. Serialize concurrent deployments using flock when available
LOCK_FILE="${OPT_DIR}/.deploy.lock"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  flock -w 120 9 || {
    echo "ERROR: Timed out waiting for deploy lock ${LOCK_FILE}" >&2
    exit 1
  }
fi

# Always refresh infra helper scripts safely (never restarts running daemon)
for helper in blue-green-reload.sh deploy-release.sh promote-staged-release.sh; do
  if [ -f "${STAGE_DIR}/infra/gcp/${helper}" ]; then
    cp -a "${STAGE_DIR}/infra/gcp/${helper}" "${OPT_DIR}/infra/${helper}.next"
    chmod 755 "${OPT_DIR}/infra/${helper}.next"
    mv -f "${OPT_DIR}/infra/${helper}.next" "${OPT_DIR}/infra/${helper}"
  fi
done

live_slot_supports_handoff() {
  if [ "$GRACEFUL_CHECKPOINT_SWAP" != "1" ]; then
    return 1
  fi
  local secret="${MILO_PROXY_SECRET:-}"
  if [ -z "$secret" ]; then
    secret="$(grep -hoE 'AGY_TRUSTED_PROXY_SECRET=[^[:space:]"'\'']+' \
      /etc/systemd/system/agy-daemon@.service \
      /etc/systemd/system/agy-daemon@.service.d/*.conf 2>/dev/null \
      | tail -n1 | cut -d= -f2- || true)"
  fi
  if [ -z "$secret" ]; then
    return 1
  fi
  local health_url="${MILO_HEALTH_URL:-}"
  if [ -z "$health_url" ]; then
    local port
    port="${MILO_CURRENT_PORT:-$(grep -oE '900[12]' /etc/nginx/conf.d/agy-upstream.inc 2>/dev/null | head -n1 || echo "9001")}"
    health_url="http://127.0.0.1:${port}/internal/health"
  fi
  curl -sf --max-time 2 "$health_url" 2>/dev/null | grep -q '"supportsVaultHandoff":true'
}

# 3b. Zero-kill active-task guard:
#     - If live slot supports checkpoint-resume + RAM Vault handoff, promote immediately without losing work.
#     - Otherwise defer slot swap into .staged-release for automatic idle cutover.
if [ "$FORCE_RELOAD" != "1" ]; then
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  if [ "$RUNNING_COUNT" -eq 0 ] && [ "$QUEUED_COUNT" -gt 0 ] && [ "$IDLE_SETTLE_SEC" -gt 0 ]; then
    sleep "$IDLE_SETTLE_SEC"
    read -r RUNNING_COUNT QUEUED_COUNT <<< "$(query_task_counts)"
  fi
  if [ "$RUNNING_COUNT" -gt 0 ]; then
    if live_slot_supports_handoff; then
      log "Live slot supports checkpoint-resume + RAM Vault handoff; promoting release (commit=${COMMIT_SHA}) cleanly while ${RUNNING_COUNT} task(s) are running (${QUEUED_COUNT} queued)."
    else
      TMP_STAGED="${STAGED_DIR}.next.$$"
      rm -rf "$TMP_STAGED"
      mkdir -p "$TMP_STAGED"
      cp -a "$ARCHIVE_PATH" "${TMP_STAGED}/milo-update.tar.gz"
      printf "%s  milo-update.tar.gz\n" "$ACTUAL_SHA" > "${TMP_STAGED}/milo-update.tar.gz.sha256"
      printf "%s\n" "$COMMIT_SHA" > "${TMP_STAGED}/commit.txt"
      date -u +%Y-%m-%dT%H:%M:%SZ > "${TMP_STAGED}/staged_at.txt"
      rm -rf "${STAGED_DIR}.prev"
      [ -e "$STAGED_DIR" ] && mv "$STAGED_DIR" "${STAGED_DIR}.prev" || true
      mv "$TMP_STAGED" "$STAGED_DIR"
      rm -rf "${STAGED_DIR}.prev"
      log "Deferred Blue-Green promotion: ${RUNNING_COUNT} active task(s) running (${QUEUED_COUNT} queued). Staged release (commit=${COMMIT_SHA}) at ${STAGED_DIR} for automatic zero-kill cutover when idle."
      exit 0
    fi
  fi
fi

# 4. Snapshot currently live artifacts for automatic rollback
ROLLBACK_DIR="${OPT_DIR}/.rollback"
rm -rf "$ROLLBACK_DIR"
mkdir -p "${ROLLBACK_DIR}/server/dist" "${ROLLBACK_DIR}/daemon" "${ROLLBACK_DIR}/mobile-dist"

HAD_SERVER=0
HAD_DAEMON=0
HAD_MOBILE=0

if [ -f "${OPT_DIR}/server/dist/milo-server" ]; then
  cp -a "${OPT_DIR}/server/dist/milo-server" "${ROLLBACK_DIR}/server/dist/milo-server"
  HAD_SERVER=1
fi
if [ -d "${OPT_DIR}/daemon/dist" ]; then
  cp -a "${OPT_DIR}/daemon/dist" "${ROLLBACK_DIR}/daemon/dist"
  HAD_DAEMON=1
fi
if [ -f "${OPT_DIR}/daemon/package.json" ]; then
  cp -a "${OPT_DIR}/daemon/package.json" "${ROLLBACK_DIR}/daemon/package.json"
fi
if [ -f "${STATIC_DIR}/index.html" ]; then
  cp -a "${STATIC_DIR}/." "${ROLLBACK_DIR}/mobile-dist/"
  HAD_MOBILE=1
fi

restore_rollback() {
  log "WARNING: Restoring previous release artifacts from ${ROLLBACK_DIR}..."
  if [ "$HAD_SERVER" -eq 1 ] && [ -f "${ROLLBACK_DIR}/server/dist/milo-server" ]; then
    cp -a "${ROLLBACK_DIR}/server/dist/milo-server" "${OPT_DIR}/server/dist/milo-server.rollback"
    chmod 755 "${OPT_DIR}/server/dist/milo-server.rollback"
    mv -f "${OPT_DIR}/server/dist/milo-server.rollback" "${OPT_DIR}/server/dist/milo-server"
  fi
  if [ "$HAD_DAEMON" -eq 1 ] && [ -d "${ROLLBACK_DIR}/daemon/dist" ]; then
    rm -rf "${OPT_DIR}/daemon/dist.rollback"
    cp -a "${ROLLBACK_DIR}/daemon/dist" "${OPT_DIR}/daemon/dist.rollback"
    rm -rf "${OPT_DIR}/daemon/dist"
    mv "${OPT_DIR}/daemon/dist.rollback" "${OPT_DIR}/daemon/dist"
  fi
  if [ -f "${ROLLBACK_DIR}/daemon/package.json" ]; then
    cp -a "${ROLLBACK_DIR}/daemon/package.json" "${OPT_DIR}/daemon/package.json"
  fi
  if [ "$HAD_MOBILE" -eq 1 ] && [ -f "${ROLLBACK_DIR}/mobile-dist/index.html" ]; then
    local tmp_mobile="${STATIC_DIR}.rollback.$$"
    rm -rf "$tmp_mobile"
    mkdir -p "$tmp_mobile"
    cp -a "${ROLLBACK_DIR}/mobile-dist/." "$tmp_mobile/"
    apply_static_perms "$tmp_mobile"
    rm -rf "${STATIC_DIR}.failed"
    [ -e "$STATIC_DIR" ] && mv "$STATIC_DIR" "${STATIC_DIR}.failed" || true
    mv "$tmp_mobile" "$STATIC_DIR"
    rm -rf "${STATIC_DIR}.failed"
  fi
  log "Rollback complete. Previous live slot remains active."
}

# 5. Atomically install new server binary, daemon dist, and static mobile bundle
cp -a "${STAGE_DIR}/server/dist/milo-server" "${OPT_DIR}/server/dist/milo-server.next"
chmod 755 "${OPT_DIR}/server/dist/milo-server.next"
mv -f "${OPT_DIR}/server/dist/milo-server.next" "${OPT_DIR}/server/dist/milo-server"

rm -rf "${OPT_DIR}/daemon/dist.next"
cp -a "${STAGE_DIR}/daemon/dist" "${OPT_DIR}/daemon/dist.next"
rm -rf "${OPT_DIR}/daemon/dist"
mv "${OPT_DIR}/daemon/dist.next" "${OPT_DIR}/daemon/dist"

# Sync daemon production npm dependencies whenever daemon/package.json changed (or node_modules missing)
if [ -f "${STAGE_DIR}/daemon/package.json" ]; then
  NEW_PKG_SHA="$(sha256sum "${STAGE_DIR}/daemon/package.json" | awk '{print $1}')"
  OLD_PKG_SHA="$(cat "${OPT_DIR}/daemon/.deps-sha256" 2>/dev/null || true)"
  cp -a "${STAGE_DIR}/daemon/package.json" "${OPT_DIR}/daemon/package.json"
  if [ "$SKIP_NPM_INSTALL" != "1" ] && { [ "$NEW_PKG_SHA" != "$OLD_PKG_SHA" ] || [ ! -d "${OPT_DIR}/daemon/node_modules" ]; }; then
    log "daemon/package.json changed (${OLD_PKG_SHA:-none} -> ${NEW_PKG_SHA:0:12}); syncing production dependencies..."
    if ! (cd "${OPT_DIR}/daemon" && "$NPM_CMD" install --omit=dev --no-audit --no-fund); then
      echo "ERROR: Failed to sync daemon production dependencies; rolling back." >&2
      restore_rollback
      exit 1
    fi
    printf "%s\n" "$NEW_PKG_SHA" > "${OPT_DIR}/daemon/.deps-sha256"
  fi
fi

TMP_STATIC="${STATIC_DIR}.next.$$"
rm -rf "$TMP_STATIC"
mkdir -p "$TMP_STATIC"
cp -a "${STAGE_DIR}/mobile/dist/." "$TMP_STATIC/"
apply_static_perms "$TMP_STATIC"
rm -rf "${STATIC_DIR}.prev"
[ -e "$STATIC_DIR" ] && mv "$STATIC_DIR" "${STATIC_DIR}.prev" || true
mv "$TMP_STATIC" "$STATIC_DIR"
rm -rf "${STATIC_DIR}.prev"

# 6. Trigger zero-downtime Blue-Green reload; roll back artifacts on failure
log "Running Blue-Green reload command: ${RELOAD_CMD}"
if ! MILO_DB_PATH="$DB_PATH" MILO_FORCE_RELOAD="$FORCE_RELOAD" MILO_GRACEFUL_CHECKPOINT_SWAP="$GRACEFUL_CHECKPOINT_SWAP" MILO_IDLE_SETTLE_SEC="$IDLE_SETTLE_SEC" bash "$RELOAD_CMD"; then
  echo "ERROR: Blue-Green reload failed; rolling back artifacts." >&2
  restore_rollback
  exit 1
fi

# 7. Promote verified static bundle into mobile-good fallback snapshot
TMP_FALLBACK="${FALLBACK_DIR}.next.$$"
rm -rf "$TMP_FALLBACK"
mkdir -p "$TMP_FALLBACK"
cp -a "${STATIC_DIR}/." "$TMP_FALLBACK/"
apply_static_perms "$TMP_FALLBACK"
rm -rf "${FALLBACK_DIR}.prev"
[ -e "$FALLBACK_DIR" ] && mv "$FALLBACK_DIR" "${FALLBACK_DIR}.prev" || true
mv "$TMP_FALLBACK" "$FALLBACK_DIR"
rm -rf "${FALLBACK_DIR}.prev"

cat > "${OPT_DIR}/.last-release" <<EOF
commit=${COMMIT_SHA}
deployed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
archive_sha256=${ACTUAL_SHA}
EOF

# Clear staged release if this promotion was triggered directly or from staged cache
if [ -d "$STAGED_DIR" ]; then
  STAGED_SHA="$(awk '{print $1}' "${STAGED_DIR}/milo-update.tar.gz.sha256" 2>/dev/null || true)"
  if [ "$STAGED_SHA" = "$ACTUAL_SHA" ]; then
    rm -rf "$STAGED_DIR"
  fi
fi

log "Deployment succeeded (commit=${COMMIT_SHA})."
