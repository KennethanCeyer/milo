<p align="center">
  <img src="./docs/assets/logo_dark.svg#gh-dark-mode-only" width="440" alt="milo logo" />
  <img src="./docs/assets/logo_light.svg#gh-light-mode-only" width="440" alt="milo logo" />
</p>

<p align="center">
  Always-on personal multi-agent daemon and cross-OS federation across iOS, macOS, Windows, and Linux.
</p>

<p align="center">
  <a href="https://milo.uplang.dev"><img src="https://img.shields.io/badge/website-milo.uplang.dev-555555?style=flat&labelColor=222222" alt="Website" /></a>
  <a href="https://github.com/KennethanCeyer/milo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/milo/ci.yml?branch=main&style=flat&label=CI&labelColor=222222" alt="CI" /></a>
  <a href="https://github.com/KennethanCeyer/up"><img src="https://img.shields.io/badge/built%20with-up-555555?style=flat&labelColor=222222" alt="Built with up" /></a>
</p>

Queue coding tasks for Gemini, Codex, Claude Code, OpenCode, Gemini CLI, and Aider from your iPhone or desktop MCP client. Sessions run in parallel across projects (and strictly in sequence within each session) even after you close your laptop, then deliver final-response alerts with diffs, summaries, charts, and media previews.

## iPhone Client

Milo ships a flat monochrome iOS client (Light and OLED Dark) backed by live Server-Sent Events (SSE), General Chat and project-grouped sessions, collapsible activity traces, usage analytics, optional TOTP 2FA, and a mobile CodeMirror 6 workspace editor.

<table>
  <tr>
    <td align="center" width="25%">
      <img src="./docs/assets/milo_iphone_demo.webp" alt="Milo iPhone live walkthrough" width="200" /><br />
      <sub>Live Walkthrough</sub>
    </td>
    <td align="center" width="25%">
      <img src="./docs/assets/milo_iphone_sessions.webp" alt="Milo iPhone project sessions" width="200" /><br />
      <sub>Project Sessions</sub>
    </td>
    <td align="center" width="25%">
      <img src="./docs/assets/milo_iphone_editor.webp" alt="Milo iPhone CodeMirror 6 editor" width="200" /><br />
      <sub>Mobile Code Editor</sub>
    </td>
    <td align="center" width="25%">
      <img src="./docs/assets/milo_iphone_light.webp" alt="Milo iPhone light mode chat" width="200" /><br />
      <sub>Light Mode and Charts</sub>
    </td>
  </tr>
</table>

## Cross-OS Federation

Milo connects **iOS**, **macOS**, **Windows**, and **Linux** around one encrypted relay hub so every machine contributes its native toolchain (Xcode signing on macOS, Playwright and Windows builds on Windows, headless CI on Linux, and prompt dispatch from iOS).

<p align="center">
  <img src="./docs/assets/federation_live_dark.webp#gh-dark-mode-only" alt="Milo 4 OS federation animation" width="880" />
  <img src="./docs/assets/federation_live_light.webp#gh-light-mode-only" alt="Milo 4 OS federation animation" width="880" />
</p>

### Federation Specification

| Layer | Specification |
| --- | --- |
| **Nodes and Roles** | **iOS**: mobile controller, QR pairing, rich push alerts. **Linux**: cloud relay hub, SQLite WAL queue, headless CI. **macOS**: Apple Silicon builds, Xcode and USB iPhone patching. **Windows**: native desktop builds, WSL2, and Playwright E2E. |
| **Transport** | Outbound TLS 1.3 mTLS and WebSocket / SSE tunnels through the Uplift edge server (`:8443`) and Cloudflare Tunnel; no inbound home firewall ports required. |
| **Auth and Encryption** | Offline Root CA (`ca.key` stays off the server), SHA-256 certificate fingerprint binding, AES-256-GCM RAM vault with HKDF-SHA256 wrapped keys, optional RFC 6238 TOTP 2FA, and zero-`.p12` Passkey device tokens. |
| **Task Routing** | SQLite WAL queue on the relay hub (`POST /api/queue`, `POST /mcp`) running up to 7 parallel sessions by default (adjustable 1 to 16) while preserving strict sequential turn order inside each session. Tasks and sessions track `executionTarget` (`local` vs `federated`), `hostName`, `hostOs` (`windows`, `macos`, `linux`, `cloud`), and `peerId`, surfaced live across the home view, session header, queue banner, queue cards, and turn headers via SSE (`federation_updated`). |
| **Media and Artifacts** | Sandboxed workspace file explorer with HTTP `206 Partial Content` streaming, Klei `.tex` (KTEX) to PNG decoding, and final-response push attachments (image, audio, video). |
| **Pairing and Failover** | Any federated desktop node can issue one-time encrypted QR pairing (`npm run pair:iphone`); Blue-Green slots (`9001` / `9002`) handle zero-downtime reloads while queued runs survive disconnects. |

## Terminal Workflow

<p align="center">
  <img src="./docs/assets/demo_dark.webp#gh-dark-mode-only" alt="Milo terminal provisioning and pairing demo" width="820" />
  <img src="./docs/assets/demo_light.webp#gh-light-mode-only" alt="Milo terminal provisioning and pairing demo" width="820" />
</p>

## Quick Start

### 1. Build and Provision Locally

Run provisioning on a trusted workstation so `ca.key` never touches the remote server. Pass any provider keys you use (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`), or omit them all if you use CLI logins (`claude`, `codex`, `opencode`, `aider`):

```bash
npm install
npm run build

# Example with optional provider keys (all keys are optional for CLI-authenticated agents)
ANTHROPIC_API_KEY="<optional>" OPENAI_API_KEY="<optional>" node daemon/dist/cli/provision.js \
  --out "$HOME/.milo" \
  --host "<server-ip>" \
  --port 8443 \
  --icon mobile/public/icon-192.png
```

`server/` holds only `ca.crt`, server TLS keys, and encrypted `vault.json`. `ca/` and `clients/` stay on your workstation.

### 2. Connect Desktop Agents Over MCP

Point your desktop AI client at the local stdio bridge (`mcp-bridge/`), which forwards JSON-RPC 2.0 calls to `POST /mcp` over TLS 1.3 mTLS:

```json
{
  "mcpServers": {
    "milo": {
      "command": "node",
      "args": ["/path/to/milo/mcp-bridge/dist/index.js"],
      "env": {
        "MILO_REMOTE_URL": "https://<server-ip>:8443",
        "MILO_CA_CERT": "/path/to/.milo/ca/ca.crt",
        "MILO_CLIENT_CERT": "/path/to/.milo/clients/pc-mcp.crt",
        "MILO_CLIENT_KEY": "/path/to/.milo/clients/pc-mcp.key",
        "MILO_UNLOCK_KEY_FILE": "/path/to/.milo/clients/pc-mcp.unlock"
      }
    }
  }
}
```

### 3. Pair or USB-Patch Your iPhone

From any federated workstation on the same Wi-Fi network, open a one-time QR pairing session:

```bash
npm run pair:iphone
```

To rebuild and install the native iOS app directly over USB from macOS:

```bash
npm run patch:iphone
```

See the [iPhone Native App Install Guide](./docs/iphone-install.md) for Developer Mode and sideloading steps.

## Core Capabilities

| Feature | Details |
| --- | --- |
| **Multi-Agent Routing** | Runs Claude Code, Codex, OpenCode, Aider, Gemini CLI, and Gemini API through one unified queue (`GET /api/providers`, `GET /api/models`). Switching agents mid-session preserves the active project directory and the 8 most recent completed turns. |
| **Parallel Sessions** | Tasks inside one session execute sequentially to preserve turn context, while different projects and sessions run concurrently (default 7, adjustable 1 to 16 via **Settings -> Parallel Sessions** or `/api/settings/concurrency`). |
| **Final-Response Push Alerts** | Dispatches notifications only when a queued task finishes or fails, with a concise title, answer summary, and optional image, video, or audio media previews (native iOS Notification Service Extension and Web Push VAPID). |
| **Workspace Editor and Analytics** | Mobile CodeMirror 6 editor with syntax highlighting (`up`, `.ll`, TypeScript, Go, Rust, Python, Shell, YAML, TOML), HTTP `206` audio/video streaming, KTEX `.tex` decoding, and token usage / cost pie chart analytics (`GET /api/usage`). |
| **Zero-Plaintext Vault and 2FA** | Credentials live encrypted in `vault.json`, decrypt only into volatile RAM or Linux `tmpfs` while tasks run, and zeroize (`Buffer.fill(0)`) on drain. Optional RFC 6238 TOTP 2FA adds scrypt-salted recovery codes and break-glass CLI recovery. |

## MCP Tools

The daemon exposes 17 tools at `POST /mcp` (protocol `2025-03-26`) and via `mcp-bridge/`:

| Tool | Purpose |
| --- | --- |
| `agent_enqueue_task` | Enqueue a prompt (with optional `executionTarget`, `hostName`, `hostOs`, `peerId`) and unlock the RAM vault with `X-Client-Unlock-Key`. |
| `agent_list_queue` | List running, queued, and recent tasks. |
| `agent_get_task` | Fetch events, thinking trace, tool calls, answer, and steerings. |
| `agent_reorder_queue` | Reorder pending queued tasks. |
| `agent_steer_task` | Inject a live steering note into a running or queued task. |
| `agent_cancel_task` | Cancel a running task or remove a queued task. |
| `workspace_list_files` | List entries inside the sandboxed workspace. |
| `workspace_read_file` | Read a UTF-8 text or source file from the workspace. |
| `workspace_write_file` | Create or overwrite a workspace file. |
| `workspace_add_repo` | Clone a Git repository into the workspace and auto-register it as a project. |
| `project_list` | List all registered Milo projects and workspace directories. |
| `project_add` | Idempotently register a workspace directory as a Milo project. |
| `project_auto_sync` | Auto-discover Git repositories under `repos/` and register missing projects. |
| `session_create` | Create a project-scoped session or a top-level General chat session. |
| `federation_status` | Inspect connected federation nodes (Cloud VM, macOS, Windows, Linux) and active/queued delegated task counts. |
| `federation_register_peer` | Register or heartbeat an external federated peer node with its OS, architecture, and agent list. |
| `daemon_status` | Report uptime, vault lock state, federation summary, and queue depth. |

## Architecture

```text
milo/
├── server/      # Native uplift edge server (mTLS proxy auth, OpenAPI 3.1.0, sendfile SPA, SSE/MCP proxy)
├── daemon/      # Multi-agent runner, SQLite WAL queue, AES-256-GCM vault, TOTP 2FA, KTEX decoder, /mcp
├── mcp-bridge/  # Local desktop stdio MCP bridge over TLS 1.3 mTLS
├── mobile/      # Monochrome iOS / PWA client (React 19, Capacitor, CodeMirror 6, Swift core)
├── website/     # Public documentation and inspector site (milo.uplang.dev)
├── infra/       # GCP e2-micro hardening, Blue-Green reloads, federation and iOS install helpers
├── docs/        # Setup, federation, user guide, 2FA, auth migration, MCP, and deployment guides
└── e2e/         # Playwright end-to-end and visual verification suite
```

## Guides and References

Full interactive docs and the mTLS / MCP inspector live at [milo.uplang.dev](https://milo.uplang.dev):

- [Setup and Federation Guide](./docs/setup-guide.md)
- [Step-by-Step User Guide (Annotated Screenshots)](./docs/user-guide.md)
- [iPhone Native App Install Guide](./docs/iphone-install.md)
- [Two-Factor Authentication and Recovery Guide](./docs/security-2fa.md)
- [Zero-.p12 Auth and Cloudflare Tunnel Migration](./docs/auth-passkey-tunnel-migration.md)
- [MCP Specification](./docs/mcp.md)
- [Deployment Guide](./docs/deployment.md)

## Development

```bash
# Build server, daemon, mcp-bridge, and mobile client
npm run build

# Run unit tests with coverage
npm run test:coverage

# Static monochrome design audit on mobile UI
npm run audit:design --workspace=mobile

# Build documentation site locally
npm run build --prefix website

# Run Playwright end-to-end verification
node e2e/run-e2e.mjs
```
