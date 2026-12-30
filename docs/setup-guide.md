# Milo Setup Guide

This guide walks you through setting up Milo from scratch, starting with a single always on cloud host and finishing with an optional 3 node federation mesh across Windows, macOS, and your cloud VM. It is written for developers who want a working personal agent daemon without reading the internal source code first.

A basic Milo setup takes about 15 minutes and needs only Steps 1 through 3. Step 4 is optional; add it whenever your cloud VM needs help from a real macOS GPU desktop or a local Windows workstation to run GUI tests, native Xcode builds, or delegated multi-agent CLI sessions (`claude`, `codex`, `opencode`, `aider`, `gemini`, `agy`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/setup_overview_dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/setup_overview_light.svg">
    <img src="./assets/setup_overview_light.svg" alt="Milo 4 step setup roadmap showing required Steps 01 to 03 and optional Step 04 federation" width="900">
  </picture>
</p>

The diagram above separates the required path from the optional expansion. Steps 1 through 3 give you a private cloud daemon reachable from your phone and desktop editors. Step 4 attaches your Mac or Windows machine to that daemon over an encrypted outbound tunnel so all 3 hosts can exchange messages and delegate work to each other.

## Before you begin

Gather these accounts and tools on your primary workstation before running the commands below. Keeping provisioning on your own machine ensures your unencrypted API keys and offline Root CA never touch the cloud VM.

| Component | Minimum requirement | Where it runs |
| :--- | :--- | :--- |
| Primary workstation | macOS, Linux, or Windows with WSL2, standalone `up v0.5.16`, `uptrans v0.3.16`, Node.js 24, Git, and `gcloud` CLI | Local |
| Cloud host | Ubuntu 24.04 LTS VM on GCP (`e2-micro` for light queues or `e2-standard-4` for parallel builds) | Cloud |
| Domain | A hostname managed on Cloudflare, such as `milo.example.com` | Edge DNS |
| Model credential | Any combination of Claude Code, Codex, OpenCode, Aider, Gemini CLI, or provider API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) | Encrypted in vault or CLI login |
| Optional federation peer | A Mac in a logged in Aqua GUI session or a Windows machine running WSL2 with `upped` and any supported coding CLI | Local |

Once those prerequisites are ready, you can build Milo locally and generate the encrypted vault.

## Step 1 Build and provision on your workstation

Install standalone `up v0.5.16` (pinned in `upkg.toml`, with embedded LLVM/lld and no external Zig/C compiler required), clone the repository, and build the daemon, edge server, web client, and MCP bridge on your trusted workstation.

```bash
curl -fsSL https://raw.githubusercontent.com/KennethanCeyer/up/v0.5.16/install.sh | UP_VERSION=0.5.16 sh
git clone https://github.com/KennethanCeyer/milo.git
cd milo
npm install
npm run build
```

Next, create the encrypted vault. Provisioning generates a random 256 bit Data Encryption Key, encrypts any optional provider keys you pass with `AES-256-GCM`, and writes the server files and client credentials into separate folders under `$HOME/.milo`. If you authenticate through CLI logins (`claude`, `codex`, `opencode`, `aider`), you can omit API key variables completely.

```bash
ANTHROPIC_API_KEY="<optional>" OPENAI_API_KEY="<optional>" node daemon/dist/cli/provision.js \
  --out "$HOME/.milo" \
  --host "milo.example.com" \
  --port 8443 \
  --icon mobile/public/icon-192.png
```

Check the generated directory layout before uploading anything to the cloud:

- `$HOME/.milo/server/` holds only `vault.json`, the public `ca.crt`, and server TLS material. Upload only this directory to the VM.
- `$HOME/.milo/ca/ca.key` is your offline Root CA private key. Leave it strictly on your workstation.
- `$HOME/.milo/clients/` holds per device credentials and `.unlock` keys used to unwrap the vault into daemon RAM.

With the build and vault ready, you can prepare the cloud VM and connect your domain.

## Step 2 Start the cloud host

Create an Ubuntu 24.04 VM in Google Cloud and bootstrap systemd, Nginx, Node.js, and the Blue-Green release layout using the repository setup script. Connect over Google Cloud Identity-Aware Proxy so you never need to expose port 22 on the public internet.

```bash
gcloud compute scp --tunnel-through-iap \
  --project="<gcp-project>" --zone="<gcp-zone>" \
  infra/gcp/setup-vm.sh "<vm-name>:/tmp/setup-vm.sh"

gcloud compute ssh --tunnel-through-iap \
  --project="<gcp-project>" --zone="<gcp-zone>" "<vm-name>" \
  --command="sudo bash /tmp/setup-vm.sh"
```

Upload only the `$HOME/.milo/server/` bundle to `/var/lib/milo/` (or legacy `/var/lib/agy-daemon/` on existing hosts), start the active slot, and verify the loopback health endpoint:

```bash
gcloud compute ssh --tunnel-through-iap \
  --project="<gcp-project>" --zone="<gcp-zone>" "<vm-name>" \
  --command="curl -sS http://127.0.0.1:9001/internal/health"
```

A healthy host returns JSON containing `"status":"ok"` and `"staticOk":true`.

### Choose your ingress and authentication path

Milo supports 2 ways to reach the daemon from your phone and desktop. For new deployments, use the zero `.p12` Cloudflare Tunnel architecture shown below because it removes manual certificate profile installation on iOS and keeps zero public inbound ports open on the VM.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/auth_boundary_dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/auth_boundary_light.svg">
    <img src="./assets/auth_boundary_light.svg" alt="Authentication and RAM vault security boundary using Passkeys, Scoped Device Tokens, and Cloudflare Tunnel" width="900">
  </picture>
</p>

As the diagram illustrates, external traffic terminates at Cloudflare Edge and enters the VM strictly over an outbound `cloudflared` tunnel into a loopback Nginx listener on `127.0.0.1:8088`. That loopback listener strips every `X-Client-Cert-*` header so unauthenticated requests always fail closed. Browsers sign in with a hardware backed WebAuthn Passkey and receive an `HttpOnly` session cookie, while desktop tools send a revocable Bearer device token. Inside the daemon, the Data Encryption Key stays exclusively in process RAM and is zeroized on lock or shutdown.

To attach the tunnel on the VM:

1. Open Cloudflare Zero Trust, navigate to **Networks -> Tunnels -> Create a tunnel**, and choose **Cloudflared**.
2. Name the tunnel `milo-daemon-tunnel` and add a Public Hostname routing `milo.example.com` to `http://127.0.0.1:8088`.
3. Install `cloudflared` on the VM, store the tunnel token at `/etc/cloudflared/token` with permissions `0600`, and start `cloudflared-milo.service`.

If you already operate an existing mTLS deployment on ports 443 and 8443, see the [Zero-.p12 Migration Specification](./auth-passkey-tunnel-migration.md) to run both stacks in parallel and switch devices without downtime. For full GCP firewall, Blue-Green deployment, and Workload Identity Federation details, read the [Deployment Guide](./deployment.md).

## Step 3 Connect your phone and desktop tools

Once your cloud host responds over HTTPS, connect your mobile browser and your local coding agent.

### Sign in from iPhone or a desktop browser

Open `https://milo.example.com` in Safari or Chrome.

- On a Passkey enabled deployment, register your first Passkey using a one time CLI invite code from the VM (`milo-daemon auth invite`) or from an already authenticated session, then add the page to your iPhone Home Screen as a PWA.
- On a legacy mTLS deployment, run `npm run pair:iphone` on the same Wi-Fi network and follow the [iPhone Install Guide](./iphone-install.md) to scan the pairing QR code.

After signing in, unlock the RAM vault once per daemon restart using Face ID or Touch ID when your authenticator supports WebAuthn PRF, or enter your vault passphrase.

### Connect desktop editors over MCP

Add `mcp-bridge` to your local editor or agent MCP configuration so desktop sessions can enqueue tasks, inspect logs, and read files on your cloud host.

With a Scoped Device Token issued from **Settings -> Security and Devices**:

```json
{
  "mcpServers": {
    "milo": {
      "command": "node",
      "args": ["/path/to/milo/mcp-bridge/dist/index.js"],
      "env": {
        "MILO_REMOTE_URL": "https://milo.example.com",
        "MILO_TOKEN_FILE": "/path/to/.milo/token",
        "MILO_UNLOCK_KEY_FILE": "/path/to/.milo/token.unlock"
      }
    }
  }
}
```

mTLS bridges using `MILO_CA_CERT`, `MILO_CLIENT_CERT`, and `MILO_CLIENT_KEY` against port 8443 (with automatic `AGY_*` fallback) are documented in the [MCP Bridge Reference](./mcp.md).

At this point your cloud Milo host is ready for daily use. Continue to Step 4 only if you also want Milo to coordinate directly with physical macOS or Windows machines.

## Step 4 Add Windows and macOS federation runners

A Linux cloud VM cannot render Metal graphics, open an interactive macOS desktop window, or test Windows specific builds. Milo solves this by running an internal `upped` and `upcom` federation hub (`milo-vm`) on port 43241 bound strictly behind GCP Identity-Aware Proxy. Your Windows and macOS machines dial out to that hub through authenticated IAP tunnels so all 3 peers can talk directly to each other with zero open inbound ports on any host.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/federation_mesh_dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/federation_mesh_light.svg">
    <img src="./assets/federation_mesh_light.svg" alt="Cross-OS federation mesh connecting Windows WSL2, Milo cloud host, and macOS Aqua GUI with delegated multi-agent session lifecycle" width="900">
  </picture>
</p>

In the topology above, every peer connects outbound to `milo-vm` using an 80 bit room key and a 256 bit end to end encryption passphrase. Messages route directly between all 3 peers: `milo-vm` can ask `mac-runner` to launch a GUI game test, `win-runner` can ping or delegate a macOS build to `mac-runner`, and `mac-runner` can delegate a Windows check back to `win-runner`.

### Why each local node runs a small daemon

When Milo decides a task requires macOS graphics or a local Windows environment, it needs a reliable receiver on that machine that stays connected, checks security rules, starts the requested coding agent (`claude`, `codex`, `opencode`, `aider`, `gemini`, or `agy`) inside the right workspace, tracks its process ID, and sends the summary back when the run finishes. Running a lightweight user level daemon (`LaunchAgent` on macOS and `systemd --user` on Windows with WSL2) handles reconnects automatically and keeps every delegated session isolated and auditable.

### Set up the macOS runner

On a MacBook or Mac mini, keep the machine logged into a graphical Aqua desktop session. If you run a headless Mac mini without a monitor, plug in an inexpensive HDMI dummy display adapter so macOS initializes a virtual GPU framebuffer for Metal and windowing frameworks. On a MacBook with its built in screen, disable AC sleep once with `sudo pmset -c sleep 0 displaysleep 0 disksleep 0`.

Install `up`, `upped`, `gcloud`, and at least one coding agent CLI (`claude`, `codex`, `opencode`, `aider`, `gemini`, or `agy`), clone your project repositories under `$HOME/workspace/`, and register the Aqua LaunchAgent:

```bash
cd ~/workspace/milo-deploy
git pull --ff-only
./scripts/mac-federation-setup.sh ~/workspace/<game-repo>
```

The installer verifies `session=Aqua`, registers `dev.uplang.milo-mac-federation`, and starts the `mac-runner` daemon automatically on login.

### Set up the Windows and WSL2 runner

On Windows 11 with WSL2 (Ubuntu with systemd enabled), install `up`, `upped`, `gcloud`, and your preferred coding agent CLI, then register the `win-runner` user service:

```bash
cd ~/workspace/milo-deploy
git pull --ff-only
./scripts/win-federation-setup.sh ~/workspace
```

Check that all 3 peers appear online in the same encrypted room:

```bash
~/workspace/milo-deploy/scripts/fed-call.sh peers
```

You should see `milo-vm`, `mac-runner`, and `win-runner` listed together.

## Delegate managed agent sessions

Each federation daemon enforces 5 security guardrails before executing any request:

1. **Peer allowlist**: Messages from peers outside `ALLOWED_PEERS` (`milo-vm`, `mac-runner`, `win-runner`) are dropped and logged.
2. **Inbound attack scan**: Every incoming payload is scanned before parsing; attempts to steal SSH keys, environment secrets, or payment data are rejected and reported to `milo-vm`.
3. **Workspace allowlist**: Delegated agent sessions can only run inside approved repository names under `$HOME/workspace/` with no path traversal.
4. **Concurrency and timeout limits**: Each runner caps simultaneous sessions (default 2) and enforces a wall clock timeout (default 900 seconds).
5. **Outbound DLP redaction**: Log tails and agent summaries pass through a secret and PII scrubber before leaving the machine, and archived test bundles exclude `.key`, `.pem`, `.p12`, `.unlock`, and `.env` files.

### Supported federation commands

Any of the 3 nodes can send structured JSON commands to another peer using `fed-call.sh` or `upped comm send`:

| Command | Direction example | What it does |
| :--- | :--- | :--- |
| `ping` | `win-runner -> mac-runner` | Returns OS, architecture, GUI session state, available workspaces, and active session count |
| `run_test` | `milo-vm -> mac-runner` | Runs a pre audited recipe (`tests`, `lint`, `smoke`, `profile`) inside a detached Git worktree and uploads artifacts |
| `session_start` | `milo-vm -> mac-runner` | Starts a managed CLI agent session (`auto`, `claude`, `codex`, `opencode`, `aider`, `gemini`, or `agy`) in an allowlisted project, replies immediately with `session_ack`, and sends `session_done` with `conversationId` when finished |
| `session_followup` | `milo-vm -> mac-runner` | Resumes the same agent conversation to re run a failed check or apply follow up instructions |
| `session_status` | `win-runner -> mac-runner` | Returns current status (`running`, `completed`, `failed`, `stopped`), exit code, and redacted output tail |
| `session_list` | `milo-vm -> win-runner` | Lists recent managed sessions tracked by the peer daemon |
| `session_stop` | `milo-vm -> mac-runner` | Terminates a running delegated agent session cleanly and confirms stop state |

### Example delegating a macOS GUI test

From Milo or your Windows workstation, start a managed agent session on `mac-runner` (pass `--agent claude`, `--agent codex`, `--agent opencode`, or `auto`):

```bash
~/workspace/milo-deploy/scripts/fed-call.sh mac-runner session_start \
  <your-repo> \
  "Launch the app in the Aqua GUI session, verify the main screen renders without crashes, and summarize any errors."
```

`mac-runner` immediately replies with `session_ack` containing a `sessionId` such as `fed_req_1797425000`. While the agent runs in the background, `mac-runner` stays responsive to `ping` and `session_status` checks. When the run completes, `mac-runner` sends back `session_done` with the redacted summary and the `conversationId` so Milo can either close the loop or send a `session_followup` to inspect a failure further.

## Troubleshooting

Use these quick checks whenever a step does not behave as expected.

| Symptom | Likely cause | Fix |
| :--- | :--- | :--- |
| Tunnel hostname returns HTTP `401` or `403` on `/api/status` | Expected before signing in because loopback Nginx `:8088` strips client cert headers | Sign in with your Passkey or pass a valid `Authorization: Bearer` device token |
| Vault shows locked after a daemon upgrade | Blue-Green reload zeroizes the previous slot's RAM DEK on exit | Unlock once from the UI or send a request with `X-Client-Unlock-Key` |
| `mac-runner` reports `displays=0` | Headless Mac has no active display framebuffer | Attach an HDMI dummy plug and confirm the LaunchAgent runs in `LimitLoadToSessionType=Aqua` |
| `win-runner` cannot find `milo-vm` in `peers` | IAP tunnel dropped or local `gcloud` session expired | Run `gcloud auth login` and restart with `systemctl --user restart milo-win-federation` |
| Delegated `session_start` returns `workspace_not_allowlisted_or_missing` | Repository name is not in `MILO_FED_ALLOWED_WORKSPACES` or not cloned under `~/workspace/` | Clone the repo into `~/workspace/<name>` and include `<name>` in the runner allowlist |
| `session_start` returns `security_rejected` | Prompt matched the inbound attack guard rules | Remove secret file paths or credential patterns from the prompt and retry |

If you run into deployment or firewall issues on Google Cloud, continue to the [Deployment Guide](./deployment.md) for systemd, Nginx, and WIF troubleshooting steps.
