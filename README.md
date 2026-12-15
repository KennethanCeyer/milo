<p align="center">
  <img src="./docs/logo.png" width="128" alt="milo logo" />
</p>

<h1 align="center">milo</h1>

<p align="center">
  Always-on personal Antigravity and Codex agent daemon with mTLS certificate-bound key vault, MCP bridge, and monochrome iOS client.
</p>

`milo` runs continuously on a hardened GCP `e2-micro` host and executes queued tasks strictly in sequence, even after the mobile client closes. A certificate signed by the offline private Root CA is required. Gemini and optional Codex credentials are encrypted separately with AES-256-GCM.

## Codex

The mobile pickers show versioned Gemini 4+ and GPT 6.3+ models. Older requests keep their original model IDs.

Choose a model under **Codex** or **Antigravity** in the composer or **Settings → Agent Model**. Each request keeps its model and effort. Milo remembers the last effort for each model on this device. The authenticated `GET /api/models` endpoint discovers models from [Codex model/list](https://developers.openai.com/codex/app-server/) and Gemini models.list, with an hourly cache. **Refresh** checks again when the queue is idle. Codex reports effort levels directly. For Gemini, Milo uses published [thinking levels](https://ai.google.dev/gemini-api/docs/thinking) when the API omits them. Unknown models without capability data use **Auto**.

The MCP and HTTP queue APIs accept `model: "codex:gpt-6.3-astra"` or `model: "gemini-4-neon"` with a supported `effort` such as `"high"`. The legacy `"codex"` value uses the CLI default. Codex uses the current project directory and the same eight prior completed turns as Antigravity. Changing agents shares that session context with the selected provider. Use a new session to start with no history.

The composer accepts up to six nonempty attachments totaling 10 MiB per request. Uploaded files stay under the active project's `milo-uploads` directory until removed from the workspace. Deleting a conversation does not delete the files. PNG, JPEG and WebP images are sent as visual input. Gemini also receives PDF data and short UTF-8 text directly. Other files are referenced by path for the agent's workspace tools. The chat previews workspace images and keeps remote URLs as links.

Navigation, the effort slider and live responses use Capacitor Haptics in native builds and the Vibration API in compatible browsers. With Tap haptics enabled, supported iOS Web Clips use WebKit switch feedback for tabs, model menus and effort levels. Hold the slider briefly before dragging to engage native switch tracking. Quick swipes may be silent. Streaming uses visual feedback on iOS Web Clips.

Under **Settings → Response notifications**, select **Enable** on the device that should receive updates. Web Push requires an HTTPS origin, an active service worker, permission from the user, and a supported browser. On iOS 16.4 or later, launch from the Home Screen. The server binds one subscription per client certificate and delivers a generic notification on completion or failure. The payload contains only task and session identifiers and status. The OS controls sound and vibration. The web app does not need to stay open. Preserve `push-vapid.json` under the private daemon data directory across deployments. For a custom origin set `AGY_VAPID_SUBJECT` to the public HTTPS site or a contact mailto URI.

**Settings → Live web search** opts new requests into Codex live web search or Google Search alongside workspace tools for Gemini 3 and 4. Without this option Codex retains its CLI default search mode and Gemini uses workspace tools. The provider decides when to search. Public queries may go to the search provider. The activity fold shows actual search events. Gemini grounding links appear below the response when returned.

The GCP deployment uses a dedicated [ChatGPT device login](https://developers.openai.com/codex/auth) with Codex CLI 0.177.4. The CLI manages token refresh during use. Milo encrypts that session in the server vault with a separate key derived from the certificate-bound vault key. The active job uses a private temporary Codex home on tmpfs. Updated credentials are encrypted on change and checked again at job exit. Local PC logins are independent. Account-wide revocation can still require a fresh device login.

**Keep the live server vault during upgrades.** The PC provisioning copy does not track server-side refreshes. The legacy PC import and refresh commands are for deployments without a dedicated server login. Do not overwrite the live vault with a PC copy.

Each request runs in an ephemeral [app-server](https://developers.openai.com/codex/app-server) thread. Commands have project write access and minimal system reads. At a regular Git checkout root Milo enables local Git writes, including the index and refs, and keeps `.git/config` and `.git/hooks` read-only. An HTTPS `origin` on github.com enables the [Codex network proxy](https://learn.chatgpt.com/docs/permissions) for that host only. Other projects remain offline. The daemon passes its configured Git author name and email for commits, without sharing its GitHub login. Authenticated pushes and private fetches require separate authorization. Linked worktrees and symlinked Git metadata do not get this grant. The GCP setup script installs the CLI and grants its bundled sandbox helper permission to create user namespaces on Ubuntu.

To reauthorize the server, wait for the queue to drain. Start `codex login --device-auth` as the daemon user with `HOME` and `CODEX_HOME` set to a new private directory on tmpfs. Complete the device prompt yourself. Run `node dist/cli/bind-codex.js <vault-path> <login-directory>` under the daemon identity, piping the provisioner's PC unlock key over authenticated SSH on stdin. Do not save that key on the server or include it in arguments. Once encrypted, remove the temporary login directory, reload the daemon and check `vault.codexServerLogin` on the authenticated status endpoint. A bare `codex login status` in the default home does not reflect the encrypted Milo session.

## Documentation

- [iPhone Native App Install Guide (KR)](./docs/iphone-install.md) — Step-by-step visual guide (rounded-box illustrations) for zero-click `.ipa` profile bundling, AltServer installation, native haptics, and completion alerts.
- [MCP Specification](./docs/mcp.md) — Streamable HTTP `/mcp` protocol, authentication headers, all 10 tool schemas, JSON-RPC examples, and local stdio bridge configuration.
- [Deployment Guide](./docs/deployment.md) — Offline PKI and vault provisioning, hardened GCP `e2-micro` setup, Git/GitHub CLI configuration, Blue-Green zero-downtime reloads, and USB iPhone `.mobileconfig` installation.

## Architecture

- **Uplift web server (`server/`)**: Native LLVM 18 `-O3` web server built on `uplift` (`SO_REUSEPORT` `upflow` + `asyncio` workers) handling strict constant-time mTLS proxy authentication, hardened security headers, fixed-window rate limiting, `@controller` MVC routing with live OpenAPI 3.1.0 (`/openapi.json`, `/docs`), zero-copy `sendfile(2)` mobile SPA delivery with primary-to-fallback self-healing, and streaming HTTP/SSE/MCP forwarding to the backend daemon.
- **Persistent sequential daemon (`daemon/`)**: Node.js 24 + TypeScript agent engine backed by SQLite WAL. Sessions are grouped by workspace project directory, stream live thoughts, tool calls, and responses over SSE (`/api/events`), and support live steering, queue reordering, and cancellation.
- **Certificate-bound key vault (`daemon/src/crypto/`)**: Encrypts `GEMINI_API_KEY` with AES-256-GCM using per-client HKDF-SHA256 wrapped DEKs tied to each client certificate's SHA-256 fingerprint. Client unlock keys remain on client devices, and decrypted RAM buffers zeroize (`Buffer.fill(0)`) once the queue drains.
- **Workspace explorer and format viewers (`daemon/src/files/`, `mobile/src/components/`)**: Sandboxed workspace browsing with HTTP `206 Partial Content` streaming for audio and video, on-the-fly Klei `.tex` (KTEX) to PNG decoding for Don't Starve Together textures, CodeMirror 6 mobile editing with syntax highlighting for TypeScript, Go, Lua, `up`, LLVM IR (`.ll`), Rust, Python, PowerShell, Shell, YAML, TOML, XML, and automatic UTF-8 detection for unregistered text extensions.
- **Repository tools (`daemon/src/agent/`)**: Built-in `git_pull` and `git_create_pr` tools alongside sandboxed `run_command` execution for working with cloned repositories under `workspace/repos/`.
- **Local MCP bridge (`mcp-bridge/`)**: Stdio JSON-RPC bridge forwarding desktop MCP client requests to the remote `/mcp` endpoint over TLS 1.3 mTLS.
- **Monochrome iOS client (`mobile/`)**: Adaptive Light/Dark React + Capacitor iOS app (Gilroy, Pretendard, Roboto Mono, Remix Icons) with project-grouped sessions, stepped Thinking Effort slider, collapsible live Think trace, scroll-linked composer dock, inline queue controls, clickable file links, code editor, and media viewers.
- **Zero-downtime infrastructure (`infra/gcp/`)**: Shielded Ubuntu 24.04 VM with IAP-only SSH, Nginx TLS 1.3 strict mTLS termination on `:8443`, sandboxed `systemd` units, and Blue-Green slot reloading (`9001` / `9002`).

## MCP Quick Reference

The remote daemon exposes 10 MCP tools at `POST /mcp` (protocol `2025-03-26`) and via the local `mcp-bridge/` stdio process:

| Tool | Purpose |
| --- | --- |
| `agent_enqueue_task` | Enqueue a prompt (unlocks vault in RAM with `X-Client-Unlock-Key`). |
| `agent_list_queue` | List running, queued, and recent tasks. |
| `agent_get_task` | Fetch full task events, thoughts, tool calls, answer, and steerings. |
| `agent_reorder_queue` | Reorder pending queued tasks. |
| `agent_steer_task` | Inject a live steering instruction into a running or queued task. |
| `agent_cancel_task` | Cancel a running task or remove a queued task. |
| `workspace_list_files` | List directory entries inside the sandboxed workspace. |
| `workspace_read_file` | Read a UTF-8 text or code file from the workspace. |
| `workspace_write_file` | Create or overwrite a workspace file. |
| `daemon_status` | Report daemon uptime, vault lock state, and queue depth. |

See [docs/mcp.md](./docs/mcp.md) for parameter schemas, JSON-RPC examples, and `mcp_config.json` setup.

## Project Layout

```text
milo/
├── server/      # Native uplift web server (mTLS proxy auth, MVC OpenAPI 3.1, zero-copy SPA, SSE/HTTP proxy)
├── daemon/      # Agent runner, SQLite WAL queue, key vault, KTEX decoder, /mcp backend
├── mcp-bridge/  # Local PC stdio MCP bridge over TLS 1.3 mTLS
├── mobile/      # Monochrome iOS / PWA client (React, Vite, Capacitor, CodeMirror 6)
├── infra/       # GCP hardening, Blue-Green reload script, iOS USB install helpers
├── docs/        # MCP specification, deployment guide, and project icon
└── e2e/         # Playwright end-to-end and visual verification suite
```

## Security Model

- **Offline Root CA**: `ca.key` never leaves the workstation. The VM holds only `ca.crt`, server TLS keys, and encrypted `vault.json`.
- **Strict TLS 1.3 mTLS**: Nginx enforces `ssl_verify_client on` on `:8443` and passes the verified client certificate PEM to the local daemon for SHA-256 fingerprint validation.
- **No plaintext API key on the server**: `GEMINI_API_KEY` is never written to disk, environment variables, systemd units, SQLite, or logs. Decryption happens only in volatile RAM during active queue execution and clears automatically when idle.

## Development

```bash
# Build daemon, mcp-bridge, and mobile client
npm run build

# Run unit tests with coverage across all workspaces
npm run test:coverage

# Static design-style compliance audit on mobile UI
npm run audit:design --workspace=mobile

# End-to-end Playwright test and screenshot verification
node e2e/run-e2e.mjs
```
