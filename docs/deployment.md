# Deployment Guide

This guide covers building Milo, generating the offline PKI and encrypted key vault, provisioning a hardened GCP `e2-micro` VM, deploying updates with zero downtime, and installing the iOS client profile on an iPhone over USB.

## Prerequisites

- Local machine with standalone `up v0.5.16` (`curl -fsSL https://raw.githubusercontent.com/KennethanCeyer/up/v0.5.16/install.sh | UP_VERSION=0.5.16 sh`, pinned in `upkg.toml`, no external Zig/C toolchain required), `uptrans v0.3.16`, Node.js 24+, OpenSSL, `gcloud` CLI authenticated against your GCP project, and `gh` CLI (if you want the remote agent to pull private repositories or open pull requests).
- Optional provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) set in your local shell during initial vault provisioning, or omit them all for CLI-authenticated agents (`claude`, `codex`, `opencode`, `aider`). Plaintext keys are never written to the server.
- For USB iPhone profile deployment: Python 3 with `pymobiledevice3` installed on the host connected to the iPhone.

## 1. Build All Workspaces

Install dependencies and compile the daemon, local MCP bridge, and mobile web bundle:

```bash
npm install
npm run build
```

This produces:

- `server/dist/milo-server`: Native `uplift` web server binary (zero-copy SPA, mTLS proxy auth, OpenAPI 3.1, SSE/HTTP proxy)
- `daemon/dist/`: Node.js agent daemon and provisioning CLI
- `mcp-bridge/dist/`: Local PC stdio-to-mTLS MCP bridge
- `mobile/dist/`: Static web client bundled with local fonts, CodeMirror 6 grammars, and icons

## 2. Reserve a Static IP and Create the GCP VM

Create a regional static IP, a Shielded Ubuntu 24.04 `e2-micro` VM (30 GB standard persistent disk), and VPC firewall rules that expose only mTLS `:8443` publicly while restricting SSH to GCP Identity-Aware Proxy (`35.235.240.0/20`):

```bash
PROJECT_ID="<your-gcp-project>"
REGION="<your-gcp-region>"
ZONE="<your-gcp-zone>"

gcloud compute addresses create milo-ip \
  --project="$PROJECT_ID" --region="$REGION"

SERVER_IP=$(gcloud compute addresses describe milo-ip \
  --project="$PROJECT_ID" --region="$REGION" --format="value(address)")

gcloud compute instances create milo-daemon \
  --project="$PROJECT_ID" --zone="$ZONE" \
  --machine-type=e2-micro \
  --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud \
  --boot-disk-size=30GB --boot-disk-type=pd-standard \
  --address="$SERVER_IP" \
  --tags=milo-daemon \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --metadata=enable-oslogin=TRUE

gcloud compute firewall-rules create milo-allow-mtls-8443 \
  --project="$PROJECT_ID" --target-tags=milo-daemon \
  --allow=tcp:8443 --source-ranges=0.0.0.0/0

gcloud compute firewall-rules create milo-allow-iap-ssh \
  --project="$PROJECT_ID" --target-tags=milo-daemon \
  --allow=tcp:22 --source-ranges=35.235.240.0/20
```

## 3. Generate Offline PKI, Encrypted Vault, and iOS Profile

Run the provisioning CLI locally on your workstation. The private Root CA key (`ca.key`) and client unlock keys (`*.unlock`) stay strictly on your machine and are never uploaded to the VM.

```bash
# All API key env vars are optional; pass only the providers you use
ANTHROPIC_API_KEY="${ANTHROPIC_API_KEY:-}" OPENAI_API_KEY="${OPENAI_API_KEY:-}" node daemon/dist/cli/provision.js \
  --out "$HOME/.milo" \
  --host "$SERVER_IP" \
  --port 8443 \
  --icon mobile/public/icon-192.png
```

Provisioning creates 2 separate output sets:

- **Upload to server (`~/.milo/server/`)**: `ca.crt`, `server.crt`, `server.key`, and `vault.json` (AES-256-GCM ciphertext + per-client HKDF-wrapped DEKs; zero plaintext keys).
- **Keep local (`~/.milo/ca/` and `~/.milo/clients/`)**: `ca.key`, `pc-mcp.{crt,key,unlock}`, `iphone.{crt,key,p12,unlock}`, and `milo-iphone.mobileconfig`.

## 4. Harden the VM and Perform the Initial Deploy

Copy `infra/gcp/setup-vm.sh` and `infra/gcp/blue-green-reload.sh` to the VM over IAP and run the hardening script. It adds 2 GB swap, installs Node.js 24, Nginx, Git, `ffmpeg`, UFW, and `unattended-upgrades`, creates the unprivileged `agy-daemon` account, configures the sandboxed `systemd` template unit (`agy-daemon@.service`), and sets up Nginx TLS 1.3 strict mTLS termination on `:8443` (with `gzip off` and `proxy_buffering off` on `/api/events` for live SSE streaming).

```bash
gcloud compute scp --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  infra/gcp/setup-vm.sh infra/gcp/blue-green-reload.sh \
  milo-daemon:/tmp/

gcloud compute ssh --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  milo-daemon --command='
    sudo bash /tmp/setup-vm.sh
    sudo mkdir -p /opt/antigravity-remote/infra
    sudo mv /tmp/blue-green-reload.sh /opt/antigravity-remote/infra/blue-green-reload.sh
    sudo chmod +x /opt/antigravity-remote/infra/blue-green-reload.sh
    sudo rm -f /tmp/setup-vm.sh
  '
```

Upload the server certificates, `vault.json`, compiled daemon, and mobile bundle:

```bash
tar -czf /tmp/milo-release.tar.gz server/dist/milo-server daemon/dist daemon/package.json package.json package-lock.json mobile/dist

gcloud compute scp --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  "$HOME/.milo/server/ca.crt" \
  "$HOME/.milo/server/server.crt" \
  "$HOME/.milo/server/server.key" \
  "$HOME/.milo/server/vault.json" \
  /tmp/milo-release.tar.gz \
  milo-daemon:/tmp/

rm -f /tmp/milo-release.tar.gz

gcloud compute ssh --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  milo-daemon --command='sudo bash -se' <<'EOF'
set -euo pipefail
mv /tmp/ca.crt /tmp/server.crt /tmp/server.key /var/lib/agy-daemon/certs/
mv /tmp/vault.json /var/lib/agy-daemon/vault.json
chown -R agy-daemon:agy-daemon /var/lib/agy-daemon/certs /var/lib/agy-daemon/vault.json
chmod 640 /var/lib/agy-daemon/certs/server.key /var/lib/agy-daemon/certs/server.crt /var/lib/agy-daemon/certs/ca.crt
chmod 600 /var/lib/agy-daemon/vault.json

tar -xzf /tmp/milo-release.tar.gz -C /opt/antigravity-remote
rm -f /tmp/milo-release.tar.gz
cd /opt/antigravity-remote && npm ci --omit=dev --workspace=daemon
rm -rf /var/lib/agy-daemon/mobile-dist/*
cp -r /opt/antigravity-remote/mobile/dist/* /var/lib/agy-daemon/mobile-dist/
chown -R agy-daemon:agy-daemon /var/lib/agy-daemon/mobile-dist

systemctl enable --now agy-daemon@9001.service
nginx -t && systemctl enable --now nginx
EOF
```

### Optional: Configure Git and GitHub CLI for Workspace Repositories

Because `agy-daemon@.service` runs with `ProtectHome=true` and `ReadWritePaths=/var/lib/agy-daemon`, Git and `gh` configuration must live inside `/var/lib/agy-daemon`:

- `HOME=/var/lib/agy-daemon`
- `GH_CONFIG_DIR=/var/lib/agy-daemon/.config/gh` (with `hosts.yml` owned by `agy-daemon:agy-daemon`, mode `0600`)
- Cloned repositories placed under `/var/lib/agy-daemon/workspace/repos/` owned by `agy-daemon:agy-daemon`

Once configured, the agent's `git_pull` and `git_create_pr` tools operate inside any cloned repository under `repos/`.

## 5. Zero-Downtime Blue-Green Updates

Subsequent releases swap cleanly between loopback slots `9001` (Blue) and `9002` (Green) without dropping active connections:

```bash
npm run build
tar -czf /tmp/milo-update.tar.gz server/dist/milo-server daemon/dist mobile/dist

gcloud compute scp --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  /tmp/milo-update.tar.gz milo-daemon:/tmp/
rm -f /tmp/milo-update.tar.gz

gcloud compute ssh --tunnel-through-iap --project="$PROJECT_ID" --zone="$ZONE" \
  milo-daemon --command='sudo bash -se' <<'EOF'
set -euo pipefail
mkdir -p /tmp/milo-unpack
tar -xzf /tmp/milo-update.tar.gz -C /tmp/milo-unpack
rm -f /tmp/milo-update.tar.gz
rm -rf /opt/antigravity-remote/daemon/dist
mv /tmp/milo-unpack/daemon/dist /opt/antigravity-remote/daemon/dist
rm -rf /var/lib/agy-daemon/mobile-dist/*
cp -r /tmp/milo-unpack/mobile/dist/* /var/lib/agy-daemon/mobile-dist/
chown -R agy-daemon:agy-daemon /var/lib/agy-daemon/mobile-dist
rm -rf /tmp/milo-unpack
/opt/antigravity-remote/infra/blue-green-reload.sh
EOF
```

`blue-green-reload.sh` starts the standby systemd slot, polls `http://127.0.0.1:<next>/internal/health` until ready, atomically rewrites `/etc/nginx/conf.d/agy-upstream.inc`, runs `nginx -t && systemctl reload nginx`, waits 2 seconds for in-flight requests to drain, and stops the previous slot.

### Automated Blue-Green CD (GitHub Actions + GCP Workload Identity Federation)

To close the continuous self-improvement loop without relaxing VM sandbox boundaries or storing static GCP JSON keys, `.github/workflows/ci.yml` includes a guarded `deploy-gcp` job that executes **only** after `test-and-audit` passes completely on `main`:

1. `test-and-audit` compiles `server`, `daemon`, `mcp-bridge`, `mobile`, and `website`, runs all unit/coverage/infra-rollback tests, and packages a SHA-256 verified `milo-release-bundle` artifact on `ubuntu-24.04`.
2. `deploy-gcp` activates only when the repository variable `MILO_CD_ENABLED` is `true`. It authenticates to GCP via keyless OIDC (**Workload Identity Federation**, restricted to `refs/heads/main`), uploads the bundle over **IAP** (`gcloud compute scp --tunnel-through-iap`), and runs `infra/gcp/deploy-release.sh`.
3. `deploy-release.sh` verifies the SHA-256 checksum, acquires a deploy lock (`flock`), snapshots current live artifacts, atomically replaces `milo-server`, `daemon/dist`, and `mobile-dist`, and runs `blue-green-reload.sh`. If the standby slot fails `/internal/health`, all artifacts are automatically rolled back while the previous live slot continues serving traffic with zero downtime. On success, `/opt/antigravity-remote/mobile-good` is refreshed to the newly verified UI bundle.

Bootstrap GCP WIF, least-privilege IAP/OS Login IAM roles, and masked GitHub Actions secrets in one command from your authenticated workstation:

```bash
./infra/gcp/setup-wif-cd.sh \
  --project "$PROJECT_ID" \
  --zone "$ZONE" \
  --vm milo-daemon \
  --repo "<owner>/<repo>"
```

All target GCP identifiers (`MILO_GCP_WIF_PROVIDER`, `MILO_GCP_SERVICE_ACCOUNT`, `MILO_GCP_PROJECT`, `MILO_GCP_ZONE`, `MILO_GCP_VM`) are stored as GitHub Secrets so they remain masked in Actions logs even on a public repository. Pass `--dry-run` to preview every `gcloud` and `gh` command first.

## 6. Deploy the iPhone Profile Over USB

`milo-iphone.mobileconfig` bundles 3 iOS payloads: the private Root CA certificate, the iPhone's `.p12` mTLS client identity, and a full-screen Home Screen Web Clip whose URL carries the device-only pairing fragment (`https://<server-ip>:8443/#pair=<unlockKey>`). URL fragments are never sent over HTTP; the app stores the key in `localStorage` on first launch and scrubs `#pair=...` from the address bar.

With the iPhone connected over USB and unlocked:

```bash
python -m pymobiledevice3 profile install "$HOME/.milo/clients/milo-iphone.mobileconfig"
```

Then complete the 2 one-time iOS steps on the device:

1. Open **Settings > General > VPN & Device Management** and install the downloaded **Milo Remote Access** profile.
2. Open **Settings > General > About > Certificate Trust Settings** and enable full trust for the private Root CA.

When updating only the Home Screen icon later, keep the same profile `PayloadUUID` and replace only the `<key>Icon</key>` base64 PNG data; iOS updates the Web Clip in place without requiring you to re-enable Root CA trust.

## 7. Verify Deployment

Check status, SSE delivery, and vault auto-lock over mTLS from your local workstation:

```bash
curl -sS \
  --cacert "$HOME/.milo/ca/ca.crt" \
  --cert "$HOME/.milo/clients/pc-mcp.crt" \
  --key "$HOME/.milo/clients/pc-mcp.key" \
  "https://${SERVER_IP}:8443/api/status"
```

When idle, `vault.unlocked` should report `false`. Connections without a valid client certificate are rejected by Nginx during the TLS 1.3 handshake.
