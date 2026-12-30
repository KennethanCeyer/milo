#!/usr/bin/env bash
set -euo pipefail

# Automated test suite for infra/gcp shell scripts and deploy-release.sh rollback guarantees.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== 1. Bash syntax check (and shellcheck when available) for all infra/gcp/*.sh scripts ==="
for f in "${SCRIPT_DIR}"/*.sh; do
  bash -n "$f"
  echo "  OK syntax: $(basename "$f")"
done
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -x \
    "${SCRIPT_DIR}/common.sh" \
    "${SCRIPT_DIR}/blue-green-reload.sh" \
    "${SCRIPT_DIR}/deploy-release.sh" \
    "${SCRIPT_DIR}/promote-staged-release.sh" \
    "${SCRIPT_DIR}/self-heal.sh" \
    "${SCRIPT_DIR}/test-deploy-release.sh"
  echo "  OK shellcheck: 0 warnings"
fi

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
  printf '#!/usr/bin/env bash\n# self-heal %s\nexit 0\n' "$version" > "${src}/infra/gcp/self-heal.sh"
  cp -a "${SCRIPT_DIR}/common.sh" "${src}/infra/gcp/common.sh"
  cp -a "${SCRIPT_DIR}/deploy-release.sh" "${src}/infra/gcp/deploy-release.sh"
  cp -a "${SCRIPT_DIR}/promote-staged-release.sh" "${src}/infra/gcp/promote-staged-release.sh"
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
if MILO_DB_PATH="$TEST_DB" MILO_IDLE_SETTLE_SEC=0 MILO_GRACEFUL_CHECKPOINT_SWAP=0 MILO_DISABLE_HOST_SECRET_DISCOVERY=1 MILO_DEPLOY_LOCK="${TMP_ROOT}/busy.lock" bash "${SCRIPT_DIR}/blue-green-reload.sh" >/dev/null 2>&1; then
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

echo "=== 10. deploy-release.sh atomically updates all infra helpers including common.sh and self-heal.sh ==="
V6_TAR="${TMP_ROOT}/v6.tar.gz"
make_release_bundle "v6.0.0" "$V6_TAR"

MILO_OPT_DIR="$OPT_DIR" MILO_STATIC_DIR="$STATIC_DIR" MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_RELOAD_CMD="$RELOAD_TRACK" MILO_DB_PATH="$TEST_DB" MILO_STAGED_DIR="$STAGED_DIR" \
MILO_IDLE_SETTLE_SEC=0 MILO_SKIP_CHOWN=1 \
  bash "${SCRIPT_DIR}/deploy-release.sh" "$V6_TAR" "${V6_TAR}.sha256" "v6helpers"

for helper in common.sh blue-green-reload.sh deploy-release.sh promote-staged-release.sh self-heal.sh; do
  test -x "${OPT_DIR}/infra/${helper}"
done
assert_contains "${OPT_DIR}/infra/self-heal.sh" "self-heal v6.0.0"
echo "  PASS atomic refresh of all 5 infra helpers (including self-heal.sh and common.sh)"

echo "=== 11. self-heal.sh skips immediately when .deploy.lock is held ==="
LOCK_TEST_DIR="${TMP_ROOT}/lock-test"
mkdir -p "$LOCK_TEST_DIR"
LOCK_FILE="${LOCK_TEST_DIR}/.deploy.lock"
LOCK_UPSTREAM="${LOCK_TEST_DIR}/agy-upstream.inc"
printf "server 127.0.0.1:9001;\n" > "$LOCK_UPSTREAM"
LOCK_SYS_LOG="${LOCK_TEST_DIR}/systemctl.log"
MOCK_SYS_LOCK="${LOCK_TEST_DIR}/mock-systemctl.sh"
cat > "$MOCK_SYS_LOCK" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "${LOCK_SYS_LOG}"
exit 0
EOF
chmod +x "$MOCK_SYS_LOCK"

LOCK_HOLDER_READY="${LOCK_TEST_DIR}/lock-ready.flag"
(
  exec 9>"$LOCK_FILE"
  flock -x 9
  touch "$LOCK_HOLDER_READY"
  sleep 10
) &
LOCK_HOLDER_PID=$!
for _ in $(seq 1 30); do
  [ -f "$LOCK_HOLDER_READY" ] && break
  sleep 0.05
done

MILO_OPT_DIR="$LOCK_TEST_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$LOCK_UPSTREAM" \
MILO_DEPLOY_LOCK="$LOCK_FILE" \
MILO_SYSTEMCTL_CMD="$MOCK_SYS_LOCK" \
MILO_DISABLE_HOST_SECRET_DISCOVERY=1 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "${LOCK_TEST_DIR}/out.log"

kill "$LOCK_HOLDER_PID" 2>/dev/null || true
wait "$LOCK_HOLDER_PID" 2>/dev/null || true

assert_contains "${LOCK_TEST_DIR}/out.log" "skipping watchdog run during Blue-Green deploy"
test ! -f "$LOCK_SYS_LOG"
echo "  PASS self-heal.sh respects .deploy.lock without touching any slot"

echo "=== 12. Checkpoint-mode blue-green-reload.sh enforces zero-502 ordering and safe rollback ==="
BG_DIR="${TMP_ROOT}/bg-test"
mkdir -p "${BG_DIR}/state"
BG_UPSTREAM="${BG_DIR}/agy-upstream.inc"
BG_EVENTS="${BG_DIR}/events.log"
printf "server 127.0.0.1:9001;\n" > "$BG_UPSTREAM"
touch "${BG_DIR}/state/active-9001"

# Mark a running task in SQLite to trigger CHECKPOINT_MODE=1
node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("UPDATE tasks SET status=? WHERE id=?").run("running", "tsk_live_1");
  db.close();
' "$TEST_DB"

MOCK_BG_SYS="${BG_DIR}/mock-systemctl.sh"
cat > "$MOCK_BG_SYS" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
unit="\${2:-}"
case "\$cmd" in
  enable)
    unit="\${3:-\${2:-}}"
    echo "systemctl:enable:\${unit}" >> "${BG_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then touch "${BG_DIR}/state/active-\${port}"; fi
    ;;
  restart)
    echo "systemctl:restart:\${unit}" >> "${BG_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then touch "${BG_DIR}/state/active-\${port}"; fi
    ;;
  stop)
    echo "systemctl:stop:\${unit}" >> "${BG_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then rm -f "${BG_DIR}/state/active-\${port}"; fi
    ;;
  disable)
    echo "systemctl:disable:\${unit}" >> "${BG_EVENTS}"
    ;;
  reload)
    echo "systemctl:reload:\${unit}" >> "${BG_EVENTS}"
    ;;
  is-active)
    unit="\${3:-\${2:-}}"
    if [ "\$unit" = "nginx.service" ]; then exit 0; fi
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    [ -n "\$port" ] && [ -f "${BG_DIR}/state/active-\${port}" ]
    ;;
esac
EOF
chmod +x "$MOCK_BG_SYS"

MOCK_BG_NGINX="${BG_DIR}/mock-nginx.sh"
cat > "$MOCK_BG_NGINX" <<EOF
#!/usr/bin/env bash
echo "nginx:\$*" >> "${BG_EVENTS}"
exit 0
EOF
chmod +x "$MOCK_BG_NGINX"

MOCK_BG_CURL="${BG_DIR}/mock-curl.sh"
cat > "$MOCK_BG_CURL" <<EOF
#!/usr/bin/env bash
set -euo pipefail
url=""
body=""
next_is_data=0
for arg in "\$@"; do
  if [ "\$next_is_data" -eq 1 ]; then
    if [ "\$arg" = "@-" ]; then
      body="\$(cat)"
    else
      body="\$arg"
    fi
    next_is_data=0
  elif [ "\$arg" = "--data-binary" ]; then
    next_is_data=1
  elif [[ "\$arg" == http://* || "\$arg" == https://* ]]; then
    url="\$arg"
  fi
done
port="\$(printf '%s' "\$url" | sed -E 's|^https?://[^:]+:([0-9]+).*|\1|')"
path="\$(printf '%s' "\$url" | sed -E 's|^https?://[^/]+||')"
if [ ! -f "${BG_DIR}/state/active-\${port}" ]; then
  exit 7
fi
if [ -f "${BG_DIR}/state/fail-health-\${port}" ] && [ "\$path" = "/internal/health" ]; then
  exit 22
fi
case "\$path" in
  /internal/health)
    echo "http:health:\${port}" >> "${BG_EVENTS}"
    printf '{"status":"ok","supportsVaultHandoff":true,"supportsGracefulLifecycle":true,"vaultUnlocked":true,"activeTasks":1}'
    ;;
  /internal/handoff/export)
    echo "http:export:\${port}" >> "${BG_EVENTS}"
    printf '{"unlocked":true,"envelope":{"version":1,"ciphertext":"sealed"}}'
    ;;
  /internal/handoff/import)
    if printf '%s' "\$body" | grep -q '"activate":false'; then
      echo "http:import-standby:\${port}" >> "${BG_EVENTS}"
      printf '{"imported":true,"activated":false,"lifecycleState":"standby"}'
    else
      echo "http:import-active:\${port}" >> "${BG_EVENTS}"
      printf '{"imported":true,"activated":true,"lifecycleState":"active"}'
    fi
    ;;
  /internal/lifecycle/drain)
    echo "http:drain:\${port}" >> "${BG_EVENTS}"
    printf '{"drained":true,"pausedTaskIds":["tsk_live_1"],"lifecycleState":"drained"}'
    ;;
  /internal/lifecycle/activate)
    echo "http:activate:\${port}" >> "${BG_EVENTS}"
    printf '{"activated":true,"state":"active","vaultUnlocked":true}'
    ;;
  *)
    exit 22
    ;;
esac
EOF
chmod +x "$MOCK_BG_CURL"

MILO_OPT_DIR="$BG_DIR" \
MILO_DB_PATH="$TEST_DB" \
MILO_UPSTREAM_INC="$BG_UPSTREAM" \
MILO_DEPLOY_LOCK="${BG_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_BG_SYS" \
MILO_NGINX_CMD="$MOCK_BG_NGINX" \
MILO_CURL_CMD="$MOCK_BG_CURL" \
MILO_IDLE_SETTLE_SEC=0 \
MILO_HEALTH_ATTEMPTS=3 \
MILO_HEALTH_SLEEP_SEC=0.05 \
  bash "${SCRIPT_DIR}/blue-green-reload.sh"

assert_contains "$BG_UPSTREAM" "server 127.0.0.1:9002;"
test -f "${BG_DIR}/state/active-9002"
test ! -f "${BG_DIR}/state/active-9001"

# Verify strict zero-502 ordering:
# export(9001) < restart(9002) < health(9002) < import-standby(9002) < nginx reload < drain(9001) < stop(9001) < activate(9002)
line_of() {
  grep -nF "$1" "$BG_EVENTS" | head -n1 | cut -d: -f1
}
L_EXPORT="$(line_of 'http:export:9001')"
L_START_NEXT="$(line_of 'systemctl:restart:agy-daemon@9002.service')"
L_HEALTH_NEXT="$(line_of 'http:health:9002')"
L_IMPORT_STANDBY="$(line_of 'http:import-standby:9002')"
L_NGINX_RELOAD="$(line_of 'systemctl:reload:nginx')"
L_DRAIN_OLD="$(line_of 'http:drain:9001')"
L_STOP_OLD="$(line_of 'systemctl:stop:agy-daemon@9001.service')"
L_ACTIVATE_NEXT="$(line_of 'http:activate:9002')"

test "$L_EXPORT" -lt "$L_START_NEXT"
test "$L_START_NEXT" -lt "$L_HEALTH_NEXT"
test "$L_HEALTH_NEXT" -lt "$L_IMPORT_STANDBY"
test "$L_IMPORT_STANDBY" -lt "$L_NGINX_RELOAD"
test "$L_NGINX_RELOAD" -lt "$L_DRAIN_OLD"
test "$L_DRAIN_OLD" -lt "$L_STOP_OLD"
test "$L_STOP_OLD" -lt "$L_ACTIVATE_NEXT"
echo "  PASS zero-502 checkpoint Blue-Green sequence verified (strict monotonic order)"

# Rollback safety: if next slot (9001) fails health check, live slot (9002) is NEVER stopped or switched
: > "$BG_EVENTS"
touch "${BG_DIR}/state/fail-health-9001"
if MILO_OPT_DIR="$BG_DIR" \
   MILO_DB_PATH="$TEST_DB" \
   MILO_UPSTREAM_INC="$BG_UPSTREAM" \
   MILO_DEPLOY_LOCK="${BG_DIR}/.deploy.lock" \
   MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
   MILO_SYSTEMCTL_CMD="$MOCK_BG_SYS" \
   MILO_NGINX_CMD="$MOCK_BG_NGINX" \
   MILO_CURL_CMD="$MOCK_BG_CURL" \
   MILO_IDLE_SETTLE_SEC=0 \
   MILO_HEALTH_ATTEMPTS=2 \
   MILO_HEALTH_SLEEP_SEC=0.05 \
   bash "${SCRIPT_DIR}/blue-green-reload.sh" >/dev/null 2>&1; then
  echo "ASSERTION FAILED: expected unhealthy standby slot to abort cutover" >&2
  exit 1
fi
rm -f "${BG_DIR}/state/fail-health-9001"
assert_contains "$BG_UPSTREAM" "server 127.0.0.1:9002;"
test -f "${BG_DIR}/state/active-9002"
test ! -f "${BG_DIR}/state/active-9001"
if grep -qF "systemctl:stop:agy-daemon@9002.service" "$BG_EVENTS"; then
  echo "ASSERTION FAILED: live slot 9002 must never be stopped when standby slot 9001 fails health check" >&2
  exit 1
fi
echo "  PASS unhealthy standby abort preserves live slot with 0ms downtime"

echo "=== 13. self-heal.sh split-brain duplicate-slot cleanup and pre-restart active-slot recheck ==="
# Case A: Both 9002 (active) and 9001 (duplicate standby) running outside deploy -> safely drains & stops 9001, activates 9002
: > "$BG_EVENTS"
touch "${BG_DIR}/state/active-9002" "${BG_DIR}/state/active-9001"
MILO_OPT_DIR="$BG_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$BG_UPSTREAM" \
MILO_DEPLOY_LOCK="${BG_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_BG_SYS" \
MILO_NGINX_CMD="$MOCK_BG_NGINX" \
MILO_CURL_CMD="$MOCK_BG_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh"

test -f "${BG_DIR}/state/active-9002"
test ! -f "${BG_DIR}/state/active-9001"
assert_contains "$BG_EVENTS" "http:drain:9001"
assert_contains "$BG_EVENTS" "systemctl:stop:agy-daemon@9001.service"
assert_contains "$BG_EVENTS" "http:activate:9002"
echo "  PASS split-brain cleanup drains and stops duplicate inactive slot safely"

# Case B: Duplicate slot has activeTasks > 0 and no proxy secret -> defer kill to avoid losing running worker
: > "$BG_EVENTS"
touch "${BG_DIR}/state/active-9002" "${BG_DIR}/state/active-9001"
MILO_OPT_DIR="$BG_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$BG_UPSTREAM" \
MILO_DEPLOY_LOCK="${BG_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="" \
MILO_DISABLE_HOST_SECRET_DISCOVERY=1 \
MILO_SYSTEMCTL_CMD="$MOCK_BG_SYS" \
MILO_NGINX_CMD="$MOCK_BG_NGINX" \
MILO_CURL_CMD="$MOCK_BG_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh"

test -f "${BG_DIR}/state/active-9001"
echo "  PASS split-brain guard refuses blind kill when standby has activeTasks and no proxy secret"

# Case C: Upstream switches from unhealthy 9001 to healthy 9002 during retry sleep -> self-heal re-checks and does NOT restart 9001
: > "$BG_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$BG_UPSTREAM"
rm -f "${BG_DIR}/state/active-9001"
touch "${BG_DIR}/state/active-9002"
(sleep 0.2; printf "server 127.0.0.1:9002;\n" > "$BG_UPSTREAM") &
FLIP_PID=$!

MILO_OPT_DIR="$BG_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$BG_UPSTREAM" \
MILO_DEPLOY_LOCK="${BG_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_BG_SYS" \
MILO_NGINX_CMD="$MOCK_BG_NGINX" \
MILO_CURL_CMD="$MOCK_BG_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0.5 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh"

wait "$FLIP_PID" || true
if grep -qF "systemctl:restart:agy-daemon@9001.service" "$BG_EVENTS"; then
  echo "ASSERTION FAILED: self-heal must re-read active upstream before restarting old slot 9001" >&2
  exit 1
fi
echo "  PASS self-heal re-verifies active upstream before restarting"

echo "=== 14. self-heal.sh vault handoff preservation on restart/failover and locked-state logging ==="
SH_DIR="${TMP_ROOT}/self-heal-vault-test"
mkdir -p "${SH_DIR}/state"
SH_UPSTREAM="${SH_DIR}/agy-upstream.inc"
SH_EVENTS="${SH_DIR}/events.log"
SH_OUT="${SH_DIR}/out.log"

MOCK_SH_SYS="${SH_DIR}/mock-systemctl.sh"
cat > "$MOCK_SH_SYS" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
unit="\${2:-}"
case "\$cmd" in
  enable)
    unit="\${3:-\${2:-}}"
    echo "systemctl:enable:\${unit}" >> "${SH_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then touch "${SH_DIR}/state/active-\${port}"; fi
    ;;
  restart)
    echo "systemctl:restart:\${unit}" >> "${SH_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then
      touch "${SH_DIR}/state/active-\${port}"
      # Simulate fresh process restart losing RAM vault until handoff import succeeds
      rm -f "${SH_DIR}/state/vault-unlocked-\${port}"
      # Optional: clear transient health failure on restart unless persistent failure is flagged
      if [ ! -f "${SH_DIR}/state/persist-fail-health-\${port}" ]; then
        rm -f "${SH_DIR}/state/fail-health-\${port}"
      fi
    fi
    ;;
  stop)
    echo "systemctl:stop:\${unit}" >> "${SH_EVENTS}"
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    if [ -n "\$port" ]; then
      rm -f "${SH_DIR}/state/active-\${port}" "${SH_DIR}/state/vault-unlocked-\${port}"
    fi
    ;;
  disable)
    echo "systemctl:disable:\${unit}" >> "${SH_EVENTS}"
    ;;
  reload)
    echo "systemctl:reload:\${unit}" >> "${SH_EVENTS}"
    ;;
  is-active)
    unit="\${3:-\${2:-}}"
    if [ "\$unit" = "nginx.service" ]; then exit 0; fi
    port="\$(printf '%s' "\$unit" | grep -oE '900[12]' || true)"
    [ -n "\$port" ] && [ -f "${SH_DIR}/state/active-\${port}" ]
    ;;
esac
EOF
chmod +x "$MOCK_SH_SYS"

MOCK_SH_NGINX="${SH_DIR}/mock-nginx.sh"
cat > "$MOCK_SH_NGINX" <<EOF
#!/usr/bin/env bash
echo "nginx:\$*" >> "${SH_EVENTS}"
exit 0
EOF
chmod +x "$MOCK_SH_NGINX"

MOCK_SH_CURL="${SH_DIR}/mock-curl.sh"
cat > "$MOCK_SH_CURL" <<EOF
#!/usr/bin/env bash
set -euo pipefail
url=""
body=""
next_is_data=0
for arg in "\$@"; do
  if [ "\$next_is_data" -eq 1 ]; then
    if [ "\$arg" = "@-" ]; then
      body="\$(cat)"
    else
      body="\$arg"
    fi
    next_is_data=0
  elif [ "\$arg" = "--data-binary" ]; then
    next_is_data=1
  elif [[ "\$arg" == http://* || "\$arg" == https://* ]]; then
    url="\$arg"
  fi
done
port="\$(printf '%s' "\$url" | sed -E 's|^https?://[^:]+:([0-9]+).*|\1|')"
path="\$(printf '%s' "\$url" | sed -E 's|^https?://[^/]+||')"
if [ ! -f "${SH_DIR}/state/active-\${port}" ]; then
  exit 7
fi
if [ -f "${SH_DIR}/state/fail-health-\${port}" ] && [ "\$path" = "/internal/health" ]; then
  exit 22
fi
case "\$path" in
  /internal/health)
    echo "http:health:\${port}" >> "${SH_EVENTS}"
    vault_bool="false"
    if [ -f "${SH_DIR}/state/vault-unlocked-\${port}" ]; then
      vault_bool="true"
    fi
    if [ -f "${SH_DIR}/state/omit-vault-health-\${port}" ]; then
      printf '{"status":"ok","supportsVaultHandoff":true,"supportsGracefulLifecycle":true}'
    else
      printf '{"status":"ok","supportsVaultHandoff":true,"supportsGracefulLifecycle":true,"vaultUnlocked":%s,"activeTasks":0}' "\$vault_bool"
    fi
    ;;
  /internal/lifecycle/status)
    echo "http:lifecycle-status:\${port}" >> "${SH_EVENTS}"
    vault_bool="false"
    if [ -f "${SH_DIR}/state/vault-unlocked-\${port}" ]; then
      vault_bool="true"
    fi
    printf '{"state":"active","vaultUnlocked":%s}' "\$vault_bool"
    ;;
  /internal/handoff/export)
    echo "http:export:\${port}" >> "${SH_EVENTS}"
    if [ -f "${SH_DIR}/state/vault-unlocked-\${port}" ]; then
      printf '{"unlocked":true,"envelope":{"version":1,"ciphertext":"sealed-from-%s"}}' "\$port"
    else
      printf '{"unlocked":false,"envelope":null}'
    fi
    ;;
  /internal/handoff/import)
    touch "${SH_DIR}/state/vault-unlocked-\${port}"
    if printf '%s' "\$body" | grep -q '"activate":false'; then
      echo "http:import-standby:\${port}" >> "${SH_EVENTS}"
      printf '{"imported":true,"activated":false,"lifecycleState":"standby"}'
    else
      echo "http:import-active:\${port}" >> "${SH_EVENTS}"
      printf '{"imported":true,"activated":true,"lifecycleState":"active"}'
    fi
    ;;
  /internal/lifecycle/drain)
    echo "http:drain:\${port}" >> "${SH_EVENTS}"
    printf '{"drained":true,"pausedTaskIds":[],"lifecycleState":"drained"}'
    ;;
  /internal/lifecycle/activate)
    echo "http:activate:\${port}" >> "${SH_EVENTS}"
    printf '{"activated":true,"state":"active"}'
    ;;
  *)
    exit 22
    ;;
esac
EOF
chmod +x "$MOCK_SH_CURL"

sh_line_of() {
  grep -nF "$1" "$SH_EVENTS" | head -n1 | cut -d: -f1
}

# Case 14A: Transient health failure on 9001, handoff export succeeds before restart -> vault preserved after restart
rm -rf "${SH_DIR:?}/state" && mkdir -p "${SH_DIR}/state"
: > "$SH_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$SH_UPSTREAM"
touch "${SH_DIR}/state/active-9001" "${SH_DIR}/state/vault-unlocked-9001" "${SH_DIR}/state/fail-health-9001"

MILO_OPT_DIR="$SH_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$SH_UPSTREAM" \
MILO_DEPLOY_LOCK="${SH_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_SH_SYS" \
MILO_NGINX_CMD="$MOCK_SH_NGINX" \
MILO_CURL_CMD="$MOCK_SH_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_RECOVER_ATTEMPTS=3 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "$SH_OUT"

test -f "${SH_DIR}/state/vault-unlocked-9001"
assert_contains "$SH_OUT" "Captured AEAD-sealed RAM Vault handoff envelope from slot 9001 before restart."
assert_contains "$SH_OUT" "Restored RAM Vault unlock state into recovered slot 9001 via handoff."
assert_contains "$SH_OUT" "Active slot 9001 recovered after restart (vaultUnlocked=true)."
SH_L_EXPORT="$(sh_line_of 'http:export:9001')"
SH_L_RESTART="$(sh_line_of 'systemctl:restart:agy-daemon@9001.service')"
SH_L_IMPORT="$(sh_line_of 'http:import-active:9001')"
test "$SH_L_EXPORT" -lt "$SH_L_RESTART"
test "$SH_L_RESTART" -lt "$SH_L_IMPORT"
echo "  PASS self-heal exports vault handoff before active-slot restart and restores vaultUnlocked=true"

# Case 14B: Crashed/unresponsive 9001 cannot export handoff -> recovers healthy but logs vaultUnlocked=false
rm -rf "${SH_DIR:?}/state" && mkdir -p "${SH_DIR}/state"
: > "$SH_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$SH_UPSTREAM"

MILO_OPT_DIR="$SH_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$SH_UPSTREAM" \
MILO_DEPLOY_LOCK="${SH_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_SH_SYS" \
MILO_NGINX_CMD="$MOCK_SH_NGINX" \
MILO_CURL_CMD="$MOCK_SH_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_RECOVER_ATTEMPTS=3 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "$SH_OUT"

test -f "${SH_DIR}/state/active-9001"
test ! -f "${SH_DIR}/state/vault-unlocked-9001"
assert_contains "$SH_OUT" "Could not export RAM Vault handoff from slot 9001 before restart"
assert_contains "$SH_OUT" "Active slot 9001 recovered after restart with RAM Vault locked (vaultUnlocked=false)"
echo "  PASS self-heal logs vaultUnlocked=false when restarted slot recovers without handoff"

# Case 14C: Persistent health failure on 9001 -> exports handoff, fails over to standby 9002, imports vault, logs vaultUnlocked=true
rm -rf "${SH_DIR:?}/state" && mkdir -p "${SH_DIR}/state"
: > "$SH_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$SH_UPSTREAM"
touch "${SH_DIR}/state/active-9001" "${SH_DIR}/state/vault-unlocked-9001" "${SH_DIR}/state/fail-health-9001" "${SH_DIR}/state/persist-fail-health-9001"

MILO_OPT_DIR="$SH_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$SH_UPSTREAM" \
MILO_DEPLOY_LOCK="${SH_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_SH_SYS" \
MILO_NGINX_CMD="$MOCK_SH_NGINX" \
MILO_CURL_CMD="$MOCK_SH_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_RECOVER_ATTEMPTS=2 \
MILO_WATCHDOG_FAILOVER_ATTEMPTS=3 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "$SH_OUT"

assert_contains "$SH_UPSTREAM" "server 127.0.0.1:9002;"
test -f "${SH_DIR}/state/active-9002"
test -f "${SH_DIR}/state/vault-unlocked-9002"
test ! -f "${SH_DIR}/state/active-9001"
assert_contains "$SH_EVENTS" "http:export:9001"
assert_contains "$SH_EVENTS" "http:import-standby:9002"
assert_contains "$SH_OUT" "Failover complete: live slot is now 9002 (vaultUnlocked=true)."
echo "  PASS self-heal failover transfers RAM Vault handoff to standby slot 9002 (vaultUnlocked=true)"

# Case 14D: Failover to standby 9002 when 9001 is dead/unexportable -> logs vaultUnlocked=false
rm -rf "${SH_DIR:?}/state" && mkdir -p "${SH_DIR}/state"
: > "$SH_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$SH_UPSTREAM"
touch "${SH_DIR}/state/fail-health-9001" "${SH_DIR}/state/persist-fail-health-9001"

MILO_OPT_DIR="$SH_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$SH_UPSTREAM" \
MILO_DEPLOY_LOCK="${SH_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_SH_SYS" \
MILO_NGINX_CMD="$MOCK_SH_NGINX" \
MILO_CURL_CMD="$MOCK_SH_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_RECOVER_ATTEMPTS=2 \
MILO_WATCHDOG_FAILOVER_ATTEMPTS=3 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "$SH_OUT"

assert_contains "$SH_UPSTREAM" "server 127.0.0.1:9002;"
test -f "${SH_DIR}/state/active-9002"
test ! -f "${SH_DIR}/state/vault-unlocked-9002"
assert_contains "$SH_OUT" "Failover complete: live slot is now 9002 with RAM Vault locked (vaultUnlocked=false)"
echo "  PASS self-heal failover logs vaultUnlocked=false when handoff was unavailable"

# Case 14E: Health endpoint omitting vaultUnlocked falls back to /internal/lifecycle/status
rm -rf "${SH_DIR:?}/state" && mkdir -p "${SH_DIR}/state"
: > "$SH_EVENTS"
printf "server 127.0.0.1:9001;\n" > "$SH_UPSTREAM"
touch "${SH_DIR}/state/active-9001" "${SH_DIR}/state/vault-unlocked-9001" "${SH_DIR}/state/fail-health-9001" "${SH_DIR}/state/omit-vault-health-9001"

MILO_OPT_DIR="$SH_DIR" \
MILO_STATIC_DIR="$STATIC_DIR" \
MILO_FALLBACK_DIR="$FALLBACK_DIR" \
MILO_UPSTREAM_INC="$SH_UPSTREAM" \
MILO_DEPLOY_LOCK="${SH_DIR}/.deploy.lock" \
MILO_PROXY_SECRET="test-secret-0123456789abcdef" \
MILO_SYSTEMCTL_CMD="$MOCK_SH_SYS" \
MILO_NGINX_CMD="$MOCK_SH_NGINX" \
MILO_CURL_CMD="$MOCK_SH_CURL" \
MILO_WATCHDOG_RETRY_SLEEP_SEC=0 \
MILO_WATCHDOG_RECOVER_ATTEMPTS=3 \
MILO_WATCHDOG_POLL_SLEEP_SEC=0.05 \
MILO_SKIP_CHOWN=1 \
MILO_SKIP_DISK_CHECK=1 \
  bash "${SCRIPT_DIR}/self-heal.sh" > "$SH_OUT"

assert_contains "$SH_EVENTS" "http:lifecycle-status:9001"
assert_contains "$SH_OUT" "Active slot 9001 recovered after restart (vaultUnlocked=true)."
echo "  PASS self-heal resolves vaultUnlocked via /internal/lifecycle/status when /internal/health omits it"

echo "All infra/gcp deploy, zero-502 Blue-Green, and anti-split-brain tests passed!"
