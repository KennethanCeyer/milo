<p align="center">
  <img src="./docs/logo.png" width="120" alt="milo logo" />
</p>

<h1 align="center">milo</h1>

<p align="center">
  Always-on personal multi-agent daemon and cross-OS federation across iOS, macOS, Windows, and Linux.
</p>

<p align="center">
  <a href="https://milo.uplang.dev"><img src="https://img.shields.io/badge/website-milo.uplang.dev-555555?style=flat&labelColor=222222" alt="Website" /></a>
  <a href="https://github.com/KennethanCeyer/milo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KennethanCeyer/milo/ci.yml?branch=main&style=flat&label=CI&labelColor=222222" alt="CI" /></a>
  <a href="https://uplang.dev"><img src="https://img.shields.io/badge/built%20with-up-555555?style=flat&labelColor=222222" alt="Built with up" /></a>
</p>

Queue coding tasks for Claude Code, Codex, OpenCode, Gemini, and Aider from your iPhone or desktop MCP client. Sessions run in parallel across projects and sequentially within each session, even after you close your laptop, and send push alerts when answers are ready.

## iPhone Client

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

Connect **iOS**, **macOS**, **Windows**, and **Linux** around one encrypted relay hub with outbound tunnels (no inbound home firewall ports required). Each machine contributes its own native toolchain, such as Xcode on macOS, desktop and WSL2 builds on Windows, headless CI on Linux, and prompt dispatch from iOS.

<p align="center">
  <img src="./docs/assets/federation_live_dark.webp#gh-dark-mode-only" alt="Milo 4 OS federation animation" width="840" />
  <img src="./docs/assets/federation_live_light.webp#gh-light-mode-only" alt="Milo 4 OS federation animation" width="840" />
</p>

## Quick Start

### 1. Provision Offline Keys and Build

Install standalone `up v0.3.0` (pinned in `upkg.toml`, no external C/Zig compiler required) and `uptrans`, then run provisioning on a trusted workstation so the Root CA key (`ca.key`) never touches your remote server. Provider API keys are optional if you use CLI-authenticated agents (`claude`, `codex`, `opencode`, `aider`):

```bash
curl -fsSL https://raw.githubusercontent.com/KennethanCeyer/up/v0.3.0/install.sh | UP_VERSION=0.3.0 sh
npm install
npm run build

node daemon/dist/cli/provision.js \
  --out "$HOME/.milo" \
  --host "<server-ip>" \
  --port 8443 \
  --icon mobile/public/icon-192.png
```

Upload only `server/` (`ca.crt`, server TLS keys, encrypted `vault.json`) to your host; keep `ca/` and `clients/` on your workstation.

### 2. Pair Your iPhone

Open a one-time encrypted QR pairing session from any workstation on the same Wi-Fi network, or sideload directly over USB from macOS (see the [iPhone Install Guide](./docs/iphone-install.md)):

```bash
npm run pair:iphone    # QR pairing
npm run patch:iphone   # macOS USB rebuild & install
```

### 3. Connect Desktop Agents Over MCP

Point Claude Code, Codex, Cursor, or Gemini CLI at the local stdio bridge (`mcp-bridge/`), which forwards JSON-RPC 2.0 calls over TLS 1.3 mTLS:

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

<p align="center">
  <img src="./docs/assets/demo_dark.webp#gh-dark-mode-only" alt="Milo terminal provisioning and pairing demo" width="800" />
  <img src="./docs/assets/demo_light.webp#gh-light-mode-only" alt="Milo terminal provisioning and pairing demo" width="800" />
</p>

## Key Capabilities

- **Multi-agent routing:** Run Claude Code, Codex, OpenCode, Aider, and Gemini in one queue and switch agents mid-session without losing project context.
- **Parallel projects, sequential turns:** Run multiple project sessions concurrently while keeping turn order strict within each session.
- **Final-response push alerts:** Get notified when queued runs finish or fail with concise summaries and media previews.
- **Mobile workspace & analytics:** Browse and edit files with CodeMirror 6, stream audio/video, view token usage charts, and monitor connected machines live.
- **RAM-only vault & optional 2FA:** Credentials stay encrypted in `vault.json`, decrypt only into RAM while jobs run, and zeroize on idle. Optional RFC 6238 TOTP 2FA and Passkey auth are supported.

## Documentation

Full guides and the interactive mTLS/MCP inspector live at [milo.uplang.dev](https://milo.uplang.dev):

| Guide | What it covers |
| --- | --- |
| [Setup &amp; Federation Guide](./docs/setup-guide.md) | Provisioning, relay hub setup, and connecting macOS/Windows/Linux nodes |
| [User Guide](./docs/user-guide.md) | Annotated walkthrough of sessions, steering, workspace editing, and analytics |
| [iPhone Native App Install](./docs/iphone-install.md) | Developer Mode, QR pairing, and macOS USB installation |
| [2FA &amp; Recovery](./docs/security-2fa.md) | TOTP setup, recovery codes, and break-glass CLI recovery |
| [Passkey &amp; Tunnel Migration](./docs/auth-passkey-tunnel-migration.md) | Zero-`.p12` Passkey auth and Cloudflare Tunnel setup |
| [MCP Reference](./docs/mcp.md) | All 17 MCP tools and JSON-RPC schemas |
| [Deployment Guide](./docs/deployment.md) | Hardened VM deployment and zero-downtime Blue-Green reloads |
