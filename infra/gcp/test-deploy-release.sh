#!/usr/bin/env bash
set -euo pipefail

# Automated test suite for infra/gcp shell scripts and deploy-release.sh rollback guarantees.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== 1. Bash syntax check for all infra/gcp/*.sh scripts ==="
for f in "${SCRIPT_DIR}"/*.sh; do
  bash -n "$f"
  echo "  OK syntax: $(basename "$f")"
done

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/milo-deploy-release-test.XXXXXX")"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

OPT_DIR="${TMP_ROOT}/opt"
STATIC_DIR="${TMP_ROOT}/mobile-dist"
FALLBACK_DIR="${OPT_DIR}/mobile-good"
# Isolate default DB path so tests never inspect a live host daemon.sqlite
export MILO_DB_PATH="${TMP_ROOT}/idle.sqlite"

make_release_bundle() {
  local version="$1"
  local out_tar="$2"
  local include_mobile="${3:-1}"
  local src="${TMP_ROOT}/bundle-${version}"
  rm -rf "$src"
  mkdir -p "${src}/server/dist" "${src}/daemon/dist" "${src}/mobile/dist" "${src}/infra/gcp"
  printf '#!/bin/sh\necho "milo-server %s"\n' "$version" > "${src}/server/dist/milo-server"
  chmod +x "${src}/server/dist/milo-server"
  printf 'export const VERSION = "%s";\n' "$version" > "${src}/daemon/dist/index.js"
  if [ "$include_mobile" = "1" ]; then
    printf '<!doctype html><title>milo %s</title>\n' "$version" > "${src}/mobile/dist/index.html"
  fi
  printf '#!/usr/bin/env bash\nexit 0\n' > "${src}/infra/gcp/blue-green-reload.sh"
  tar -czf "$out_tar" -C "$src" .
  sha256sum "$out_tar" > "${out_tar}.sha256"
}

assert_contains() {
  local file="$1"
  local expected="$2"
  if ! grep -qF "$expected" "$file"; then
    echo "ASSERTION FAILED: expected '${expected}' in ${file}" >&2
    cat "$file" >&2
    exit 1
  fi
}

echo "=== 2. Happy path deploy + SHA-256 verification + mobile-good update ==="
V1_TAR="${TMP_ROOT}/v1.tar.gz"
make_release_bundle "v1.0.0" "$V1_TAR"

RELOAD_OK="${TMP_ROOT}/reload-ok.sh"
cat > "$RELOAD_OK" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "mock reload ok"
EOF
chmod +x "$RELOAD_OK"

MILO_OPT_DIR="$OPT_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_OK" \
MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "$V1_TAR" "${V1_TAR}.sha256" "abc1234"

assert_contains "${OPT_DIR}/server/dist/milo-server" "milo-server v1.0.0"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v1.0.0"
assert_contains "${STATIC_DIR}/index.html" "milo v1.0.0"
assert_contains "${FALLBACK_DIR}/index.html" "milo v1.0.0"
assert_contains "${OPT_DIR}/.last-release" "commit=abc1234"
echo "  PASS happy path"

echo "=== 3. Rejects SHA-256 mismatch before mutating live state ==="
V2_TAR="${TMP_ROOT}/v2.tar.gz"
make_release_bundle "v2.0.0" "$V2_TAR"
BAD_SHA="${TMP_ROOT}/bad.sha256"
echo "0000000000000000000000000000000000000000000000000000000000000000  v2.tar.gz" > "$BAD_SHA"

if MILO_OPT_DIR="$OPT_DIR" \
   MILO_STATIC_DIR="$STATIC_DIR" \
   MILO_FALLBACK_DIR="$FALLBACK_DIR" \
   MILO_RELOAD_CMD="$RELOAD_OK" \
   MILO_SKIP_CHOWN=1 \
   bash "${SCRIPT_DIR}/deploy-release.sh" "$V2_TAR" "$BAD_SHA" "badsha" >/dev/null 2>&1; then
  echo "ASSERTION FAILED: expected SHA-256 mismatch to fail" >&2
  exit 1
fi
assert_contains "${STATIC_DIR}/index.html" "milo v1.0.0"
echo "  PASS checksum guard"

echo "=== 4. Rejects incomplete archive missing mobile/dist/index.html ==="
BROKEN_TAR="${TMP_ROOT}/broken.tar.gz"
make_release_bundle "v2-broken" "$BROKEN_TAR" 0

if MILO_OPT_DIR="$OPT_DIR" \
   MILO_STATIC_DIR="$STATIC_DIR" \
   MILO_FALLBACK_DIR="$FALLBACK_DIR" \
   MILO_RELOAD_CMD="$RELOAD_OK" \
   MILO_SKIP_CHOWN=1 \
   bash "${SCRIPT_DIR}/deploy-release.sh" "$BROKEN_TAR" "${BROKEN_TAR}.sha256" "broken" >/dev/null 2>&1; then
  echo "ASSERTION FAILED: expected incomplete archive to fail" >&2
  exit 1
fi
assert_contains "${STATIC_DIR}/index.html" "milo v1.0.0"
echo "  PASS bundle validation guard"

echo "=== 5. Automatically rolls back all artifacts when Blue-Green reload fails ==="
RELOAD_FAIL="${TMP_ROOT}/reload-fail.sh"
cat > "$RELOAD_FAIL" <<'EOF'
#!/usr/bin/env bash
echo "simulated standby slot health failure" >&2
exit 1
EOF
chmod +x "$RELOAD_FAIL"

if MILO_OPT_DIR="$OPT_DIR" \
   MILO_STATIC_DIR="$STATIC_DIR" \
   MILO_FALLBACK_DIR="$FALLBACK_DIR" \
   MILO_RELOAD_CMD="$RELOAD_FAIL" \
   MILO_SKIP_CHOWN=1 \
   bash "${SCRIPT_DIR}/deploy-release.sh" "$V2_TAR" "${V2_TAR}.sha256" "v2fail" >/dev/null 2>&1; then
  echo "ASSERTION FAILED: expected failed reload to return non-zero" >&2
  exit 1
fi

assert_contains "${OPT_DIR}/server/dist/milo-server" "milo-server v1.0.0"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v1.0.0"
assert_contains "${STATIC_DIR}/index.html" "milo v1.0.0"
assert_contains "${FALLBACK_DIR}/index.html" "milo v1.0.0"
echo "  PASS automatic rollback"

echo "=== 6. Defers Blue-Green swap when active tasks are running and auto-promotes once idle ==="
TEST_DB="${TMP_ROOT}/daemon.sqlite"
STAGED_DIR="${OPT_DIR}/.staged-release"
RELOAD_CALLED="${TMP_ROOT}/reload-called.flag"
RELOAD_TRACK="${TMP_ROOT}/reload-track.sh"
cat > "$RELOAD_TRACK" <<EOF
#!/usr/bin/env bash
set -euo pipefail
touch "${RELOAD_CALLED}"
echo "tracked reload ok"
EOF
chmod +x "$RELOAD_TRACK"

node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL)");
  db.prepare("INSERT INTO tasks (id, status) VALUES (?, ?)").run("tsk_live_1", "running");
  db.close();
' "$TEST_DB"

V3_TAR="${TMP_ROOT}/v3.tar.gz"
make_release_bundle "v3.0.0" "$V3_TAR"

MILO_OPT_DIR="$OPT_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" \
MILO_DB_PATH="$TEST_DB" \
MILO_STAGED_DIR="$STAGED_DIR" \
MILO_GRACEFUL_CHECKPOINT_SWAP=0 \
MILO_IDLE_SETTLE_SEC=0 \
MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "$V3_TAR" "${V3_TAR}.sha256" "v3busy"

test ! -f "$RELOAD_CALLED"
test -f "${STAGED_DIR}/milo-update.tar.gz"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v1.0.0"
assert_contains "${STATIC_DIR}/index.html" "milo v1.0.0"
echo "  PASS active-task deferral (live slot untouched, release staged)"

# Direct blue-green-reload.sh must also refuse while tasks are running
if MILO_DB_PATH="$TEST_DB" MILO_IDLE_SETTLE_SEC=0 bash "${SCRIPT_DIR}/blue-green-reload.sh" >/dev/null 2>&1; then
  echo "ASSERTION FAILED: blue-green-reload.sh must refuse swap while tasks are running" >&2
  exit 1
fi
echo "  PASS blue-green-reload busy guard"

# Timer promoter must remain a no-op while tasks are running
MILO_OPT_DIR="$OPT_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_STAGED_DIR="$STAGED_DIR" \
MILO_DEPLOY_CMD="${SCRIPT_DIR}/deploy-release.sh" \
MILO_DB_PATH="$TEST_DB" \
MILO_GRACEFUL_CHECKPOINT_SWAP=0 \
MILO_IDLE_SETTLE_SEC=0 \
MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/promote-staged-release.sh"
test ! -f "$RELOAD_CALLED"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v1.0.0"

# Mark task completed -> promoter automatically installs staged v3.0.0 and cleans up
node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("UPDATE tasks SET status=? WHERE id=?").run("completed", "tsk_live_1");
  db.close();
' "$TEST_DB"

MILO_OPT_DIR="$OPT_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" \
MILO_DEPLOY_CMD="${SCRIPT_DIR}/deploy-release.sh" \
MILO_DB_PATH="$TEST_DB" \
MILO_STAGED_DIR="$STAGED_DIR" \
MILO_IDLE_SETTLE_SEC=0 \
MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/promote-staged-release.sh"

test -f "$RELOAD_CALLED"
test ! -d "$STAGED_DIR"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v3.0.0"
assert_contains "${STATIC_DIR}/index.html" "milo v3.0.0"
assert_contains "${OPT_DIR}/.last-release" "commit=v3busy"
echo "  PASS automatic idle staged promotion"

echo "=== 7. setup-wif-cd.sh --dry-run smoke test ==="
DRY_OUT="$(bash "${SCRIPT_DIR}/setup-wif-cd.sh" \
  --project "demo-project" \
  --zone "us-west1-b" \
  --vm "milo-vm" \
  --repo "example/milo" \
  --dry-run)"
echo "$DRY_OUT" | grep -q "workload-identity-pools"
echo "$DRY_OUT" | grep -q "roles/iap.tunnelResourceAccessor"
echo "$DRY_OUT" | grep -q "roles/compute.osAdminLogin"
echo "$DRY_OUT" | grep -q "MILO_GCP_WIF_PROVIDER"
echo "$DRY_OUT" | grep -q "MILO_CD_ENABLED"
echo "  PASS setup-wif-cd.sh dry-run"

echo "=== 8. Checkpoint-resume + RAM Vault handoff promotes immediately even with active tasks ==="
node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("UPDATE tasks SET status=? WHERE id=?").run("running", "tsk_live_1");
  db.close();
' "$TEST_DB"

# Start a quick mock health server in background and capture its port cleanly
HEALTH_PORT_FILE="${TMP_ROOT}/health_port.txt"
node -e '
  const fs = require("node:fs");
  const http = require("node:http");
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", supportsVaultHandoff: true, vaultUnlocked: true }));
  });
  srv.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(process.argv[1], String(srv.address().port));
  });
  setTimeout(() => process.exit(0), 15000);
' "$HEALTH_PORT_FILE" &
HEALTH_PID=$!
for _ in $(seq 1 30); do
  [ -s "$HEALTH_PORT_FILE" ] && break
  sleep 0.1
done
HPORT="$(cat "$HEALTH_PORT_FILE")"
rm -f "$RELOAD_CALLED"
make_release_bundle "v4.0.0" "${TMP_ROOT}/v4.tar.gz"

MILO_OPT_DIR="$OPT_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" \
MILO_DB_PATH="$TEST_DB" \
MILO_STAGED_DIR="$STAGED_DIR" \
MILO_PROXY_SECRET="test-handoff-secret-1234567890" \
MILO_HEALTH_URL="http://127.0.0.1:${HPORT}/internal/health" \
MILO_IDLE_SETTLE_SEC=0 \
MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "${TMP_ROOT}/v4.tar.gz" "${TMP_ROOT}/v4.tar.gz.sha256" "v4handoff"

kill "$HEALTH_PID" 2>/dev/null || true
test -f "$RELOAD_CALLED"
assert_contains "${OPT_DIR}/daemon/dist/index.js" "v4.0.0"
assert_contains "${STATIC_DIR}/index.html" "milo v4.0.0"
assert_contains "${OPT_DIR}/.last-release" "commit=v4handoff"
echo "  PASS immediate checkpoint-handoff promotion while tasks are active"

echo "=== 9. Syncs daemon/package.json production dependencies only when manifest changes ==="
NPM_LOG="${TMP_ROOT}/npm-calls.log"
MOCK_NPM="${TMP_ROOT}/mock-npm.sh"
cat > "$MOCK_NPM" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "${NPM_LOG}"
mkdir -p node_modules
EOF
chmod +x "$MOCK_NPM"

PKG_SRC="${TMP_ROOT}/bundle-v5"
rm -rf "$PKG_SRC"
mkdir -p "${PKG_SRC}/server/dist" "${PKG_SRC}/daemon/dist" "${PKG_SRC}/mobile/dist" "${PKG_SRC}/infra/gcp"
printf '#!/bin/sh\necho "milo-server v5"\n' > "${PKG_SRC}/server/dist/milo-server"
chmod +x "${PKG_SRC}/server/dist/milo-server"
printf 'export const VERSION = "v5.0.0";\n' > "${PKG_SRC}/daemon/dist/index.js"
printf '{"name":"@milo/daemon","dependencies":{"qrcode":"^1.5.4"}}\n' > "${PKG_SRC}/daemon/package.json"
printf '<!doctype html><title>milo v5.0.0</title>\n' > "${PKG_SRC}/mobile/dist/index.html"
printf '#!/usr/bin/env bash\nexit 0\n' > "${PKG_SRC}/infra/gcp/blue-green-reload.sh"
tar -czf "${TMP_ROOT}/v5.tar.gz" -C "$PKG_SRC" .
sha256sum "${TMP_ROOT}/v5.tar.gz" > "${TMP_ROOT}/v5.tar.gz.sha256"

# Reset task to completed for clean deploy
node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("UPDATE tasks SET status=? WHERE id=?").run("completed", "tsk_live_1");
  db.close();
' "$TEST_DB"

MILO_OPT_DIR="$OPT_DIR" MILO_STATIC_DIR="$STATIC_DIR" MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" MILO_DB_PATH="$TEST_DB" MILO_STAGED_DIR="$STAGED_DIR" \
MILO_NPM_CMD="$MOCK_NPM" MILO_IDLE_SETTLE_SEC=0 MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "${TMP_ROOT}/v5.tar.gz" "${TMP_ROOT}/v5.tar.gz.sha256" "v5deps"

assert_contains "${OPT_DIR}/daemon/package.json" "qrcode"
assert_contains "$NPM_LOG" "install --omit=dev --no-audit --no-fund"
CALL_COUNT_1="$(wc -l < "$NPM_LOG" | tr -d ' ')"
test "$CALL_COUNT_1" -eq 1

# Second deploy with identical package.json must skip npm install
MILO_OPT_DIR="$OPT_DIR" MILO_STATIC_DIR="$STATIC_DIR" MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" MILO_DB_PATH="$TEST_DB" MILO_STAGED_DIR="$STAGED_DIR" \
MILO_NPM_CMD="$MOCK_NPM" MILO_IDLE_SETTLE_SEC=0 MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "${TMP_ROOT}/v5.tar.gz" "${TMP_ROOT}/v5.tar.gz.sha256" "v5deps-repeat"

CALL_COUNT_2="$(wc -l < "$NPM_LOG" | tr -d ' ')"
test "$CALL_COUNT_2" -eq 1
echo "  PASS daemon/package.json production dependency sync & idempotent caching"

echo "All infra/gcp deploy & rollback tests passed!"
