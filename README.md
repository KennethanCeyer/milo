<p align="center">
  <img src="./docs/logo.png" width="128" alt="milo logo" />
</p>

<h1 align="center">milo</h1>

<p align="center">
  Always-on personal Antigravity and Codex agent daemon with an <a href="https://github.com/KennethanCeyer/uplift">uplift</a> mTLS edge server, certificate-bound key vault, MCP bridge, and monochrome iOS client.
</p>

<p align="center">
  <a href="https://milo.uplang.dev"><img src="https://img.shields.io/badge/website-milo.uplang.dev-555555?style=flat&labelColor=222222" alt="Website" /></a>
  <a href="https://github.com/KennethanCeyer/milo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/milo/ci.yml?branch=main&style=flat&label=CI&labelColor=222222" alt="CI" /></a>
  <a href="https://github.com/KennethanCeyer/up"><img src="https://img.shields.io/badge/built%20with-up-555555?style=flat&labelColor=222222" alt="Built with up" /></a>
</p>

`milo` runs continuously on a hardened Google Cloud `e2-micro` host and executes queued coding tasks strictly in sequence, even after your phone or laptop disconnects. Every incoming connection requires [mutual TLS (mTLS)](https://en.wikipedia.org/wiki/Mutual_authentication) backed by an offline private Root CA, while Gemini and optional Codex credentials stay encrypted at rest with [AES-256-GCM](https://en.wikipedia.org/wiki/Galois/Counter_Mode) and per-certificate [HKDF-SHA256](https://datatracker.ietf.org/doc/html/rfc5869) key wrapping.

Instead of keeping long-running AI agent sessions tied to an open laptop lid, `milo` persists the queue in [SQLite WAL](https://www.sqlite.org/wal.html), streams live thinking traces and tool calls over [Server-Sent Events (SSE)](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events), and exposes the same daemon to both desktop [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) clients and an installable iOS app.

![milo provisioning, status, and pairing demo](./docs/assets/demo_dark.svg#gh-dark-mode-only)
![milo provisioning, status, and pairing demo](./docs/assets/demo_light.svg#gh-light-mode-only)

## Quick Start

Setting up a fresh host takes three steps: build and provision certificates locally on your workstation, connect your desktop AI client over the local MCP bridge, and pair your iPhone with a single QR scan.

### 1. Build and Provision Locally

Run provisioning only on your trusted workstation so the offline Root CA private key (`ca.key`) never touches the remote server.

```bash
npm install
npm run build

GEMINI_API_KEY="<your-gemini-api-key>" node daemon/dist/cli/provision.js \
  --out "$HOME/.agy-remote" \
  --host "<server-ip>" \
  --port 8443 \
  --icon mobile/public/icon-192.png
```

Provisioning splits its output into two boundaries: `server/` holds only `ca.crt`, server TLS keys, and the encrypted `vault.json`, whereas `ca/` and `clients/` keep `ca.key`, per-device unlock keys, and `milo-iphone.mobileconfig` on your workstation. See the [Deployment Guide](./docs/deployment.md) for hardened Ubuntu 24.04 setup and zero-downtime Blue-Green reloads.

### 2. Connect Desktop Agents Over MCP

`milo` includes a local stdio [JSON-RPC 2.0](https://www.jsonrpc.org/specification) bridge (`mcp-bridge/`) that forwards desktop MCP requests to the remote `POST /mcp` endpoint over TLS 1.3 mTLS. Add the following entry to your agent's MCP configuration file:

```json
{
  "mcpServers": {
    "milo": {
      "command": "node",
      "args": ["/path/to/milo/mcp-bridge/dist/index.js"],
      "env": {
        "AGY_REMOTE_URL": "https://<server-ip>:8443",
        "AGY_CA_CERT": "/path/to/.agy-remote/ca/ca.crt",
        "AGY_CLIENT_CERT": "/path/to/.agy-remote/clients/pc-mcp.crt",
        "AGY_CLIENT_KEY": "/path/to/.agy-remote/clients/pc-mcp.key",
        "AGY_UNLOCK_KEY_FILE": "/path/to/.agy-remote/clients/pc-mcp.unlock"
      }
    }
  }
}
```

Once connected, any MCP-compatible agent on your workstation can enqueue tasks, steer active runs, and read or write files inside the remote workspace.

### 3. Pair the iOS Client

With your iPhone and workstation on the same Wi-Fi network, run the one-time encrypted pairing server:

```bash
npm run pair:iphone
```

Scan the printed QR code from the Milo iOS app or the system Camera app to transfer the encrypted certificate profile directly into the [iOS Keychain](https://developer.apple.com/documentation/security/keychain_services). Follow the [iPhone Native App Install Guide](./docs/iphone-install.md) for [AltServer](https://altstore.io/) sideloading and first-launch setup.

## Models, Attachments, and Client Controls

Once the daemon is running, both the mobile client and MCP callers share the same session history, model discovery cache, and workspace storage.

### Model Routing and Shared Session Context

The mobile picker lists versioned Gemini 4+ and GPT 6.3+ models discovered through `GET /api/models`, which queries [Codex `model/list`](https://developers.openai.com/codex/app-server/) and Gemini `models.list` with an hourly cache (select **Refresh** when the queue is idle to force a check). Each request stores its chosen model and reasoning effort, and the mobile client remembers the last effort level used per model. Codex reports supported effort levels directly; for Gemini, `milo` falls back to published [Gemini thinking levels](https://ai.google.dev/gemini-api/docs/thinking) when omitted by the API, or **Auto** for unrecognized models.

Both the HTTP queue API and MCP tools accept explicit identifiers such as `model: "codex:gpt-6.3-astra"` or `model: "gemini-4-neon"` paired with an `effort` level such as `"high"` (the legacy `"codex"` value uses the CLI default). Switching between Antigravity and Codex inside a session carries forward the active project directory and the 8 most recent completed turns; open a new session whenever you want a clean context.

### File Attachments and Live Web Search

The composer accepts up to 6 nonempty attachments totaling 10 MiB per request. Uploaded files live under the active project's `milo-uploads` directory until you remove them, so deleting a conversation leaves workspace artifacts intact. PNG, JPEG, and WebP images are passed as visual input, Gemini also receives PDFs and short UTF-8 text files directly, and all other files are passed by path for the agent's workspace tools.

Enabling **Settings -> Live web search** opts new requests into Codex live web search or Google Search alongside workspace tools for Gemini 3 and 4. When disabled, Codex uses its CLI default search behavior and Gemini uses workspace tools only. Actual search events appear inside the collapsible activity trace, and Gemini grounding links render below the response.

### Haptics and Web Push Notifications

Navigation, the reasoning effort slider, and live responses trigger [Capacitor Haptics](https://capacitorjs.com/docs/apis/haptics) in native builds and the [Vibration API](https://developer.mozilla.org/en-US/docs/Web/API/Vibration_API) in compatible browsers. On iOS Web Clips with Tap haptics enabled, tabs, model menus, and effort steps use WebKit switch feedback (hold the slider briefly before dragging to engage native switch tracking).

To receive completion or failure alerts while the app is closed, select **Enable** under **Settings -> Response notifications** on an HTTPS origin with an active service worker (on iOS 16.4 or later, launch from the Home Screen). The daemon binds one [Web Push](https://developer.mozilla.org/en-US/docs/Web/API/Push_API) subscription per client certificate and sends a minimal payload containing only task ID, session ID, and status. Keep `push-vapid.json` ([VAPID](https://datatracker.ietf.org/doc/html/rfc8292) keys) intact under the daemon data directory across upgrades, and set `AGY_VAPID_SUBJECT` to your HTTPS origin or `mailto:` URI when using a custom domain.

### Codex Server Login and Sandbox Boundaries

GCP deployments use a dedicated [ChatGPT device login](https://developers.openai.com/codex/auth) managed by Codex CLI 0.177.4. `milo` encrypts that login in the live server vault under a separate key derived from the certificate-bound vault key and mounts an isolated temporary Codex home on Linux [tmpfs](https://en.wikipedia.org/wiki/Tmpfs) for each job, re-encrypting refreshed tokens on change and on job exit. Preserve the live server `vault.json` during upgrades instead of overwriting it with an older workstation copy, because the workstation copy does not track server-side token refreshes.

Each Codex request executes in an ephemeral [app-server](https://developers.openai.com/codex/app-server/) thread with write access restricted to the active project directory. Inside a regular Git checkout root, `milo` allows local Git writes (index and refs) while keeping `.git/config` and `.git/hooks` read-only. When `origin` points to `github.com` over HTTPS, the [Codex network proxy](https://learn.chatgpt.com/docs/permissions) opens access strictly to that host while other repositories stay offline. Linked worktrees and symlinked Git metadata do not receive write grants.

To reauthorize the server after an account-wide revocation, wait for the queue to drain, run `codex login --device-auth` as the daemon user with `HOME` and `CODEX_HOME` pointing to a fresh `tmpfs` directory, and bind the session by piping your workstation unlock key over authenticated SSH stdin:

```bash
cat "$HOME/.agy-remote/clients/pc-mcp.unlock" | \
  gcloud compute ssh --tunnel-through-iap "<instance-name>" --command='
    sudo -u agy-daemon node /opt/antigravity-remote/daemon/dist/cli/bind-codex.js \
      /var/lib/agy-daemon/vault.json "<tmpfs-login-directory>"
  '
```

Delete the temporary `tmpfs` directory once encrypted, reload the daemon, and verify `vault.codexServerLogin` on `GET /api/status`.

## Architecture

`milo` separates edge authentication, persistent queue execution, cryptography, file serving, and client surfaces into clear workspace boundaries:

- **Uplift edge server (`server/`)**: Native LLVM 18 `-O3` server built with [`up`](https://github.com/KennethanCeyer/up) and [`uplift`](https://github.com/KennethanCeyer/uplift) (`SO_REUSEPORT` `upflow` and `asyncio` workers). Handles constant-time mTLS proxy validation, security headers, fixed-window rate limiting, `@controller` MVC routing with live [OpenAPI 3.1.0](https://spec.openapis.org/oas/v3.1.0) (`/openapi.json`, `/docs`), zero-copy [`sendfile(2)`](https://man7.org/linux/man-pages/man2/sendfile.2.html) SPA delivery with fallback self-healing, and streaming HTTP/SSE/MCP proxying.
- **Persistent sequential daemon (`daemon/src/`)**: Written in `.up` and transpiled to ES modules with [`uptrans`](https://uptrans.uplang.dev) (`uptrans emit-js`), backed by SQLite WAL. Groups sessions by project directory, streams live thoughts, tool calls, and responses over SSE (`/api/events`), and supports live steering, queue reordering, and cancellation.
- **Certificate-bound key vault (`daemon/src/crypto/`)**: Encrypts `GEMINI_API_KEY` and optional Codex credentials with AES-256-GCM using per-client HKDF-SHA256 wrapped DEKs tied to each client certificate's SHA-256 fingerprint. Unlock keys remain on client devices, and decrypted RAM buffers zeroize (`Buffer.fill(0)`) as soon as the queue drains.
- **Workspace explorer and media viewers (`daemon/src/files/`, `mobile/src/components/`)**: Sandboxed workspace browser with HTTP `206 Partial Content` audio and video streaming, on-the-fly Klei `.tex` (KTEX) to PNG texture decoding, and [CodeMirror 6](https://codemirror.net/) mobile editing with syntax highlighting for `up`, LLVM IR (`.ll`), TypeScript, Go, Lua, Rust, Python, Shell, PowerShell, YAML, TOML, and XML.
- **Local MCP bridge (`mcp-bridge/src/`)**: Written in `.up` (`uptrans emit-js`) to forward desktop stdio JSON-RPC 2.0 MCP calls to `/mcp` over TLS 1.3 mTLS.
- **Monochrome iOS client (`mobile/src/`)**: Written in `.up` and `.upx` and bundled with [`uptrans`](https://uptrans.uplang.dev) (`uptrans web bundle`), pairing React 19 and [Capacitor](https://capacitorjs.com/) with project-grouped sessions, stepped reasoning effort slider, collapsible live Think trace, inline queue controls, code editor, and media viewers.
- **Zero-downtime infrastructure (`infra/gcp/`)**: Shielded Ubuntu 24.04 VM with [IAP](https://cloud.google.com/iap/docs/using-tcp-forwarding) SSH only, Nginx TLS 1.3 strict mTLS termination on `:8443`, sandboxed `systemd` units, and Blue-Green slot reloading (`9001` and `9002`).

## MCP Quick Reference

The remote daemon exposes 10 core MCP tools at `POST /mcp` (protocol `2025-03-26`) and through the local `mcp-bridge/` stdio process:

| Tool | Purpose |
| --- | --- |
| `agent_enqueue_task` | Enqueue a prompt and unlock the vault in RAM using `X-Client-Unlock-Key`. |
| `agent_list_queue` | List running, queued, and recent tasks. |
| `agent_get_task` | Fetch full task events, thinking trace, tool calls, answer, and steerings. |
| `agent_reorder_queue` | Reorder pending queued tasks. |
| `agent_steer_task` | Inject a live steering instruction into a running or queued task. |
| `agent_cancel_task` | Cancel a running task or remove a queued task. |
| `workspace_list_files` | List directory entries inside the sandboxed workspace. |
| `workspace_read_file` | Read a UTF-8 text or code file from the workspace. |
| `workspace_write_file` | Create or overwrite a workspace file. |
| `workspace_add_repo` | Clone a Git repository (`https://`, `ssh://`, `git@`, or `owner/repo`) into the workspace and auto-register it as a Milo project. |
| `project_list` | List all registered Milo projects and workspace directories. |
| `project_add` | Idempotently register a workspace directory as a Milo project. |
| `project_auto_sync` | Auto-discover Git repositories under `repos/` and register all missing Milo projects. |
| `session_create` | Create a project-scoped session or a top-level General (no-project) chat session. |
| `daemon_status` | Report daemon uptime, vault lock state, and queue depth. |

See [docs/mcp.md](./docs/mcp.md) for complete parameter schemas, JSON-RPC examples, and client setup instructions.

## Security Model

Every layer assumes the remote host could eventually be inspected at rest and keeps long-term authority off the server:

- **Offline Root CA**: `ca.key` never leaves your workstation. The VM holds only `ca.crt`, server TLS keys, and encrypted `vault.json`.
- **Strict TLS 1.3 mTLS**: Nginx enforces `ssl_verify_client on` on `:8443` and forwards the verified client certificate PEM to the local daemon for SHA-256 fingerprint and revocation validation.
- **Parallel Sessions (Configurable Concurrency)**: Tasks within the same session execute strictly sequentially to preserve turn context, while different projects and sessions run concurrently up to **7** active sessions by default (adjustable **1–16** in **Settings -> Parallel Sessions** or via `GET`/`PATCH /api/settings/concurrency` / `AGY_MAX_CONCURRENT_SESSIONS`). Includes a **Parallel Codex sessions** toggle (`allowConcurrentCodex`, default `true`) and persists settings in SQLite; increasing the limit immediately dispatches waiting cross-session tasks without restarting the daemon.
- **Optional Two-Factor Authentication (TOTP) & Secure Recovery**: Enable RFC 6238 TOTP (**Google Authenticator**, **KeePassXC**, **KeePassDX**) from top-right **Settings -> Two-Factor Auth (Optional)** with local SVG QR generation, monotonic anti-replay, 5-strike exponential lockout, 10 scrypt-salted single-use recovery codes, and local break-glass CLI recovery. See [docs/security-2fa.md](./docs/security-2fa.md).
- **No plaintext credentials on disk**: `GEMINI_API_KEY` is never written to disk, environment variables, `systemd` units, SQLite, or logs. Decryption happens strictly in volatile RAM while the queue is active and clears automatically when idle.

## Documentation

Full interactive architecture notes, an mTLS and MCP schema inspector, and operations runbooks are published at [milo.uplang.dev](https://milo.uplang.dev). Repository guides are also available directly under `docs/`:

- [Setup and Federation Guide](./docs/setup-guide.md): Illustrated step by step walkthrough covering workstation provisioning, cloud VM bootstrap, Cloudflare Tunnel and Passkey sign in, desktop MCP setup, and optional 3 node Windows and macOS federation with managed `agy` sessions.
- [Zero-.p12 Auth and Cloudflare Tunnel Migration](./docs/auth-passkey-tunnel-migration.md): Architecture and 3 phase zero downtime rollout specification replacing client `.p12` profiles with WebAuthn Passkeys, Scoped Device Tokens, and RAM Vault v2.
- [Step-by-Step User Guide (Annotated Screenshots)](./docs/user-guide.md): Illustrated walkthrough with annotated screenshots and pointer leader lines covering top-level General Chat (no project), active-session-first home grouping with collapsed empty projects, Token Usage and Estimated Cost pie chart analytics (`GET /api/usage`) with collapsible per-item breakdown, auto-scrolling project selection, Think Trace, Effort slider, Code Editor, optional 2FA setup/recovery, and local MCP repo/project automation.
- [Two-Factor Authentication and Recovery Guide](./docs/security-2fa.md): Optional Google Authenticator and KeePassXC TOTP setup, threat model, scrypt recovery codes, REST API, and local Break-Glass recovery CLI.
- [iPhone Native App Install Guide](./docs/iphone-install.md): Visual step-by-step walkthrough for [AltServer](https://altstore.io/) `.ipa` sideloading, one-time iOS Developer Mode setup, and 1 second encrypted QR pairing.
- [MCP Specification](./docs/mcp.md): Streamable HTTP `/mcp` protocol, authentication headers, tool schemas (including `workspace_add_repo`, `project_add`, `project_auto_sync`, `session_create`), JSON-RPC examples, and local stdio bridge configuration.
- [Deployment Guide](./docs/deployment.md): Offline PKI and vault provisioning, hardened GCP `e2-micro` setup, Blue-Green zero-downtime reloads, and USB `.mobileconfig` fallback installation.

## Project Layout

```text
milo/
├── server/      # Native uplift edge server (mTLS proxy auth, OpenAPI 3.1.0, sendfile SPA, SSE/MCP proxy)
├── daemon/      # Agent runner, SQLite WAL queue, key vault, KTEX decoder, /mcp backend
├── mcp-bridge/  # Local PC stdio MCP bridge over TLS 1.3 mTLS
├── mobile/      # Monochrome iOS / PWA client (React, Capacitor, CodeMirror 6)
├── website/     # Public documentation and inspector site (milo.uplang.dev)
├── infra/       # GCP hardening, Blue-Green reload script, iOS install helpers
├── docs/        # MCP specification, deployment guide, iPhone install guide, SVG assets
└── e2e/         # Playwright end-to-end and visual verification suite
```

## Development

Build every workspace, run the test suite, audit UI style compliance, and execute end-to-end Playwright verification locally:

```bash
# Build server, daemon, mcp-bridge, and mobile client
npm run build

# Run unit tests with coverage across all workspaces
npm run test:coverage

# Static design-style compliance audit on mobile UI
npm run audit:design --workspace=mobile

# Build the documentation site locally
npm run build --prefix website

# End-to-end Playwright verification
node e2e/run-e2e.mjs
```
