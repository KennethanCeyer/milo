#!/usr/bin/env bash
set -euo pipefail

# Atomic release installer with SHA-256 verification, Blue-Green reload,
# automatic rollback on health-check failure, and fallback mobile-good refresh.
#
# Usage:
#   deploy-release.sh <archive.tar.gz> [checksum.sha256] [commit-sha]
#
# Environment overrides (primarily for automated tests):
#   MILO_OPT_DIR       (default: /opt/antigravity-remote)
#   MILO_STATIC_DIR    (default: /var/lib/agy-daemon/mobile-dist)
#   MILO_FALLBACK_DIR  (default: /opt/antigravity-remote/mobile-good)
#   MILO_RELOAD_CMD    (default: /opt/antigravity-remote/infra/blue-green-reload.sh)
#   MILO_SKIP_CHOWN    (default: 0; set to 1 in non-root unit tests)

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
SKIP_CHOWN="${MILO_SKIP_CHOWN:-0}"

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

if [ ! -f "$ARCHIVE_PATH" ]; then
  echo "ERROR: Release archive not found: ${ARCHIVE_PATH}" >&2
  exit 1
fi

# 1. Verify SHA-256 checksum if provided
if [ -n "$CHECKSUM_PATH" ]; then
  if [ ! -f "$CHECKSUM_PATH" ]; then
    echo "ERROR: Checksum file not found: ${CHECKSUM_PATH}" >&2
    exit 1
  fi
  EXPECTED_SHA="$(awk '{print $1}' "$CHECKSUM_PATH" | head -n1)"
  ACTUAL_SHA="$(sha256sum "$ARCHIVE_PATH" | awk '{print $1}')"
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

# 5. Update blue-green reload helper if bundled in release archive
if [ -f "${STAGE_DIR}/infra/gcp/blue-green-reload.sh" ]; then
  cp -a "${STAGE_DIR}/infra/gcp/blue-green-reload.sh" "${OPT_DIR}/infra/blue-green-reload.sh.next"
  chmod 755 "${OPT_DIR}/infra/blue-green-reload.sh.next"
  mv -f "${OPT_DIR}/infra/blue-green-reload.sh.next" "${OPT_DIR}/infra/blue-green-reload.sh"
fi

# 6. Atomically install new server binary, daemon dist, and static mobile bundle
cp -a "${STAGE_DIR}/server/dist/milo-server" "${OPT_DIR}/server/dist/milo-server.next"
chmod 755 "${OPT_DIR}/server/dist/milo-server.next"
mv -f "${OPT_DIR}/server/dist/milo-server.next" "${OPT_DIR}/server/dist/milo-server"

rm -rf "${OPT_DIR}/daemon/dist.next"
cp -a "${STAGE_DIR}/daemon/dist" "${OPT_DIR}/daemon/dist.next"
rm -rf "${OPT_DIR}/daemon/dist"
mv "${OPT_DIR}/daemon/dist.next" "${OPT_DIR}/daemon/dist"

TMP_STATIC="${STATIC_DIR}.next.$$"
rm -rf "$TMP_STATIC"
mkdir -p "$TMP_STATIC"
cp -a "${STAGE_DIR}/mobile/dist/." "$TMP_STATIC/"
apply_static_perms "$TMP_STATIC"
rm -rf "${STATIC_DIR}.prev"
[ -e "$STATIC_DIR" ] && mv "$STATIC_DIR" "${STATIC_DIR}.prev" || true
mv "$TMP_STATIC" "$STATIC_DIR"
rm -rf "${STATIC_DIR}.prev"

# 7. Trigger zero-downtime Blue-Green reload; roll back artifacts on failure
log "Running Blue-Green reload command: ${RELOAD_CMD}"
if ! bash "$RELOAD_CMD"; then
  echo "ERROR: Blue-Green reload failed; rolling back artifacts." >&2
  restore_rollback
  exit 1
fi

# 8. Promote verified static bundle into mobile-good fallback snapshot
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
archive_sha256=$(sha256sum "$ARCHIVE_PATH" | awk '{print $1}')
EOF

log "Deployment succeeded (commit=${COMMIT_SHA})."
