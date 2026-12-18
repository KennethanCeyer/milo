#!/usr/bin/env bash
set -euo pipefail

# Atomic release installer with SHA-256 verification, active-task-safe staging,
# Blue-Green reload, automatic rollback on health-check failure, and fallback refresh.
#
# Usage:
#   deploy-release.sh <archive.tar.gz> [checksum.sha256] [commit-sha]

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <archive.tar.gz> [checksum.sha256] [commit-sha]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ARCHIVE_PATH="$1"
CHECKSUM_PATH="${2:-}"
COMMIT_SHA="${3:-unknown}"

OPT_DIR="${MILO_OPT_DIR:-/opt/antigravity-remote}"
STATIC_DIR="${MILO_STATIC_DIR:-/var/lib/agy-daemon/mobile-dist}"
FALLBACK_DIR="${MILO_FALLBACK_DIR:-${OPT_DIR}/mobile-good}"
RELOAD_CMD="${MILO_RELOAD_CMD:-${OPT_DIR}/infra/blue-green-reload.sh}"
DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
STAGED_DIR="${MILO_STAGED_DIR:-${OPT_DIR}/.staged-release}"
UPSTREAM_INC="${MILO_UPSTREAM_INC:-/etc/nginx/conf.d/agy-upstream.inc}"
FORCE_RELOAD="${MILO_FORCE_RELOAD:-0}"
GRACEFUL_CHECKPOINT_SWAP="${MILO_GRACEFUL_CHECKPOINT_SWAP:-1}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"
SKIP_CHOWN="${MILO_SKIP_CHOWN:-0}"
SKIP_NPM_INSTALL="${MILO_SKIP_NPM_INSTALL:-0}"
NPM_CMD="${MILO_NPM_CMD:-npm}"

log() {
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "[milo-deploy-release] ${ts} $*"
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

# Load shared infra helper library (prefer newest copy from extracted release archive)
# shellcheck source=infra/gcp/common.sh
if [ -f "${STAGE_DIR}/infra/gcp/common.sh" ]; then
  source "${STAGE_DIR}/infra/gcp/common.sh"
elif [ -f "${SCRIPT_DIR}/common.sh" ]; then
  source "${SCRIPT_DIR}/common.sh"
elif [ -f "${OPT_DIR}/infra/common.sh" ]; then
  source "${OPT_DIR}/infra/common.sh"
else
  echo "ERROR: Missing Milo infra helper library common.sh" >&2
  exit 1
fi

mkdir -p "$OPT_DIR" "${OPT_DIR}/server/dist" "${OPT_DIR}/daemon" "${OPT_DIR}/infra" "$STATIC_DIR" "$FALLBACK_DIR"

# 3. Serialize concurrent deployments and block self-heal.sh watchdog using flock
LOCK_FILE="${MILO_DEPLOY_LOCK:-${OPT_DIR}/.deploy.lock}"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -w 120 9; then
    echo "ERROR: Timed out waiting for deploy lock ${LOCK_FILE}" >&2
    exit 1
  fi
  export MILO_DEPLOY_LOCK_HELD=1
fi

# Always refresh all infra helper scripts atomically (including common.sh and self-heal.sh)
for helper in common.sh blue-green-reload.sh deploy-release.sh promote-staged-release.sh self-heal.sh; do
  if [ -f "${STAGE_DIR}/infra/gcp/${helper}" ]; then
    milo_atomic_copy_file "${STAGE_DIR}/infra/gcp/${helper}" "${OPT_DIR}/infra/${helper}" "755"
  fi
done

# 3b. Zero-kill active-task guard:
#     - If live slot supports checkpoint-resume + RAM Vault handoff, promote immediately without losing work.
#     - Otherwise defer slot swap into .staged-release for automatic idle cutover.
if [ "$FORCE_RELOAD" != "1" ]; then
  COUNTS="$(milo_settle_task_counts "$DB_PATH" "$IDLE_SETTLE_SEC")"
  read -r RUNNING_COUNT QUEUED_COUNT <<< "$COUNTS"
  if [ "$RUNNING_COUNT" -gt 0 ]; then
    LIVE_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
    PROXY_SECRET="$(milo_resolve_proxy_secret)"
    if milo_slot_supports_handoff "$LIVE_PORT" "$PROXY_SECRET" "$GRACEFUL_CHECKPOINT_SWAP"; then
      log "Live slot ${LIVE_PORT} supports checkpoint-resume + RAM Vault handoff; promoting release (commit=${COMMIT_SHA}) cleanly while ${RUNNING_COUNT} task(s) are running (${QUEUED_COUNT} queued)."
    else
      TMP_STAGED="${STAGED_DIR}.next.$$"
      rm -rf "$TMP_STAGED"
      mkdir -p "$TMP_STAGED"
      cp -a "$ARCHIVE_PATH" "${TMP_STAGED}/milo-update.tar.gz"
      printf "%s  milo-update.tar.gz\n" "$ACTUAL_SHA" > "${TMP_STAGED}/milo-update.tar.gz.sha256"
      printf "%s\n" "$COMMIT_SHA" > "${TMP_STAGED}/commit.txt"
      date -u +%Y-%m-%dT%H:%M:%SZ > "${TMP_STAGED}/staged_at.txt"
      rm -rf "${STAGED_DIR}.prev"
      if [ -e "$STAGED_DIR" ]; then
        mv "$STAGED_DIR" "${STAGED_DIR}.prev"
      fi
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
    milo_atomic_copy_file "${ROLLBACK_DIR}/server/dist/milo-server" "${OPT_DIR}/server/dist/milo-server" "755"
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
    milo_atomic_swap_dir "${ROLLBACK_DIR}/mobile-dist" "$STATIC_DIR" "$SKIP_CHOWN"
  fi
  log "Rollback complete. Previous live slot remains active."
}

# 5. Atomically install new server binary, daemon dist, and static mobile bundle
milo_atomic_copy_file "${STAGE_DIR}/server/dist/milo-server" "${OPT_DIR}/server/dist/milo-server" "755"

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

milo_atomic_swap_dir "${STAGE_DIR}/mobile/dist" "$STATIC_DIR" "$SKIP_CHOWN"

# 6. Trigger zero-downtime Blue-Green reload; roll back artifacts on failure
log "Running Blue-Green reload command: ${RELOAD_CMD}"
if ! MILO_OPT_DIR="$OPT_DIR" \
     MILO_DB_PATH="$DB_PATH" \
     MILO_UPSTREAM_INC="$UPSTREAM_INC" \
     MILO_DEPLOY_LOCK="$LOCK_FILE" \
     MILO_DEPLOY_LOCK_HELD=1 \
     MILO_FORCE_RELOAD="$FORCE_RELOAD" \
     MILO_GRACEFUL_CHECKPOINT_SWAP="$GRACEFUL_CHECKPOINT_SWAP" \
     MILO_IDLE_SETTLE_SEC="$IDLE_SETTLE_SEC" \
     bash "$RELOAD_CMD"; then
  echo "ERROR: Blue-Green reload failed; rolling back artifacts." >&2
  restore_rollback
  exit 1
fi

# 7. Promote verified static bundle into mobile-good fallback snapshot
milo_atomic_swap_dir "$STATIC_DIR" "$FALLBACK_DIR" "$SKIP_CHOWN"

DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
milo_atomic_write_file "${OPT_DIR}/.last-release" "$(printf "commit=%s\ndeployed_at=%s\narchive_sha256=%s\n" "$COMMIT_SHA" "$DEPLOYED_AT" "$ACTUAL_SHA")"

# Clear staged release if this promotion was triggered directly or from staged cache
if [ -d "$STAGED_DIR" ]; then
  STAGED_SHA="$(awk '{print $1}' "${STAGED_DIR}/milo-update.tar.gz.sha256" 2>/dev/null || true)"
  if [ "$STAGED_SHA" = "$ACTUAL_SHA" ]; then
    rm -rf "$STAGED_DIR"
  fi
fi

log "Deployment succeeded (commit=${COMMIT_SHA})."
