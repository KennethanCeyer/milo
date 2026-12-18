#!/usr/bin/env bash
set -euo pipefail

# Timer-driven zero-kill promoter for staged Milo releases.
# Checks /opt/antigravity-remote/.staged-release/ and promotes it via deploy-release.sh
# when zero tasks are running OR when the live slot supports checkpoint-resume + RAM Vault handoff.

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

STAGED_DIR="${MILO_STAGED_DIR:-${OPT_DIR}/.staged-release}"
DEPLOY_CMD="${MILO_DEPLOY_CMD:-${OPT_DIR}/infra/deploy-release.sh}"
DB_PATH="${MILO_DB_PATH:-/var/lib/agy-daemon/daemon.sqlite}"
UPSTREAM_INC="${MILO_UPSTREAM_INC:-/etc/nginx/conf.d/agy-upstream.inc}"
IDLE_SETTLE_SEC="${MILO_IDLE_SETTLE_SEC:-3}"
GRACEFUL_CHECKPOINT_SWAP="${MILO_GRACEFUL_CHECKPOINT_SWAP:-1}"

ARCHIVE="${STAGED_DIR}/milo-update.tar.gz"
CHECKSUM="${STAGED_DIR}/milo-update.tar.gz.sha256"
COMMIT_FILE="${STAGED_DIR}/commit.txt"

if [ ! -f "$ARCHIVE" ]; then
  exit 0
fi

COUNTS="$(milo_settle_task_counts "$DB_PATH" "$IDLE_SETTLE_SEC")"
read -r RUNNING_COUNT QUEUED_COUNT <<< "$COUNTS"

if [ "$RUNNING_COUNT" -gt 0 ]; then
  PROXY_SECRET="$(milo_resolve_proxy_secret)"
  CUR_PORT="$(milo_detect_active_port "$UPSTREAM_INC")"
  if ! milo_slot_supports_handoff "$CUR_PORT" "$PROXY_SECRET" "$GRACEFUL_CHECKPOINT_SWAP"; then
    exit 0
  fi
fi

COMMIT_SHA="unknown"
if [ -f "$COMMIT_FILE" ]; then
  COMMIT_SHA="$(tr -d '\r\n' < "$COMMIT_FILE")"
fi

milo_log "milo-staged-reload" "Promoting staged release (commit=${COMMIT_SHA}, running=${RUNNING_COUNT}, queued=${QUEUED_COUNT})..."
exec bash "$DEPLOY_CMD" "$ARCHIVE" "$CHECKSUM" "$COMMIT_SHA"
