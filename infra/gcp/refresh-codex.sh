#!/usr/bin/env bash
# Run from the provisioning PC. Only the encrypted vault crosses IAP.
set -euo pipefail
cd "$(dirname "$0")/../.."
vm="${MILO_VM:?Set MILO_VM to your GCP VM instance name}"
zone="${MILO_ZONE:?Set MILO_ZONE to your GCP zone (e.g. us-central1-a)}"
project_flag=()
[[ -n "${MILO_PROJECT:-}" ]] && project_flag=(--project="$MILO_PROJECT")
root="${MILO_PROVISION_DIR:-$HOME/.agy-remote}"
auth="${1:-${CODEX_HOME:-$HOME/.codex}/auth.json}"
if [[ $# == 0 && ! -f "$auth" ]] && command -v wslpath >/dev/null; then
  ps="$(command -v powershell.exe || echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)"
  winhome="$("$ps" -NoProfile -Command '$HOME' | tr -d '\r')"
  auth="$(wslpath -u "$winhome")/.codex/auth.json"
fi
npm run build -w daemon
npm run import-codex -w daemon -- --out "$root" --auth "$auth"
vault="$root/server/vault.json"
flags=("${project_flag[@]}" --zone="$zone" --tunnel-through-iap --quiet)
# Confirm the intended VM before transmitting anything.
host=$(node -e 'console.log(new URL(require(process.argv[1]).serverUrl).hostname)' "$root/manifest.json")
ip=$(gcloud compute instances describe "$vm" "${project_flag[@]}" --zone="$zone" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')
[[ "$host" == "$ip" ]] || { echo 'VM address differs from the Milo provisioning manifest.' >&2; exit 1; }
name="milo-vault-$(openssl rand -hex 12)"
gcloud compute scp "${flags[@]}" "$vault" "$vm:~/$name"
remote=$(cat <<'REMOTE'
set -eu
trap 'rm -f "$incoming"' EXIT
sudo node - "$incoming" <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const file = '/var/lib/agy-daemon/vault.json';
const previous = fs.readFileSync(file);
const { encryptedCodex: before, ...existing } = JSON.parse(previous);
if (existing.encryptedCodexSession) throw Error('Milo uses a dedicated server login. PC update cancelled.');
const { encryptedCodex: next, ...incoming } = JSON.parse(fs.readFileSync(process.argv[2]));
assert(next && next.aad === 'milo:codex-access:v1');
if (JSON.stringify(incoming) !== JSON.stringify(existing)) throw Error('Vault bindings differ. Update cancelled.');
if (JSON.stringify(before) === JSON.stringify(next)) {
  console.log('Server vault is current.');
  process.exit(0);
}
const db = new (require('node:sqlite').DatabaseSync)('/var/lib/agy-daemon/daemon.sqlite', { readOnly: true });
if (db.prepare("SELECT count(*) n FROM tasks WHERE status IN ('running','queued')").get().n) {
  throw Error('Queue busy. Retry when Milo is idle.');
}
db.close();
const { uid, gid } = fs.statSync(file);
function replace(data) {
  const tmp = file + '.' + process.pid;
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
  fs.chownSync(tmp, uid, gid);
  fs.renameSync(tmp, file);
}
replace(JSON.stringify({ ...existing, encryptedCodex: next }, null, 2));
try {
  execFileSync('/opt/antigravity-remote/infra/blue-green-reload.sh', { stdio: 'inherit' });
} catch (err) {
  replace(previous);
  throw err;
}
NODE
REMOTE
)
gcloud compute ssh "${flags[@]}" "$vm" --command="incoming=\$HOME/$name
$remote"
