# Milo MCP Specification

Milo exposes a Streamable HTTP Model Context Protocol (MCP) endpoint at `POST /mcp` and ships a local stdio bridge (`mcp-bridge/`) so desktop AI clients can enqueue tasks, steer active runs, and read or edit files on the remote daemon.

## Transport and Authentication

Every request to `/mcp` passes through two security layers before reaching `McpHandler`:

1. **TLS 1.3 mutual TLS (mTLS)**: Nginx listens on `:8443` with `ssl_verify_client on` and validates the client certificate against the private Root CA (`/var/lib/agy-daemon/certs/ca.crt`). Connections without a signed client certificate fail during the TLS handshake.
2. **Certificate fingerprint and vault unlock**: Nginx forwards the URL-encoded client certificate in `X-Client-Cert-Pem` alongside an internal shared proxy secret (`X-Proxy-Secret`). The daemon parses the X.509 certificate, verifies its SHA-256 fingerprint against `vault.json`, and checks that the client has not been revoked.

Requests that need to unlock encrypted provider credentials in RAM (specifically `agent_enqueue_task` when the vault is locked) must also include the client's device-held unlock key:

```http
POST /mcp HTTP/1.1
Content-Type: application/json
X-Client-Unlock-Key: <base64url-client-unlock-key>
```

Because `vault.json` binds each wrapped data encryption key to a specific client certificate SHA-256 fingerprint via HKDF-SHA256, an unlock key cannot be reused with a different certificate. Once the task queue drains, the daemon zeroes the decrypted API key buffer in RAM (`Buffer.fill(0)`) and returns the vault to a locked state.

## Protocol Version and JSON-RPC Methods

Milo implements JSON-RPC 2.0 with MCP protocol version `2025-03-26`.

| Method | Type | Response |
| --- | --- | --- |
| `initialize` | Request | Returns `protocolVersion: "2025-03-26"`, `capabilities: { tools: { listChanged: false } }`, and `serverInfo: { name: "milo", version: "1.0.0" }`. |
| `notifications/initialized` | Notification | Returns HTTP `202 Accepted` with an empty body (no JSON-RPC payload). |
| `ping` | Request | Returns an empty result object `{}`. |
| `tools/list` | Request | Returns `{ tools: [...] }` listing all 13 tools and their JSON Schemas. |
| `tools/call` | Request | Invokes a tool by `params.name` with `params.arguments`. Returns `{ content: [{ type: "text", text }], isError: boolean }`. |

Unknown JSON-RPC methods return error code `-32601` (`Method not found`).

### Example `initialize` Exchange

Request:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize"
}
```

Response:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-03-26",
    "capabilities": {
      "tools": {
        "listChanged": false
      }
    },
    "serverInfo": {
      "name": "milo",
      "version": "1.0.0"
    }
  }
}
```

## Tool Reference

All tool results are serialized as pretty-printed JSON inside `result.content[0].text`. Validation or runtime errors return `result.isError: true` with the error message in `result.content[0].text`.

### `agent_enqueue_task`

Submits a task to the persistent sequential queue. If the vault is locked, the daemon unlocks it in RAM using the request's client certificate and `X-Client-Unlock-Key` header before starting the worker.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `string` | Yes | Instruction for the remote agent. |
| `sessionId` | `string` | No | Session ID bound to a workspace project directory. Prior turns in the session are included as context. |
| `project` | `string` | No | Target project name (e.g. `up.num`, `milo`) used to auto-resolve or auto-create a session when `sessionId` is omitted. |
| `projectDirectory` | `string` | No | Workspace-relative project directory (e.g. `repos/up.num`) used to auto-register and resolve a session when `sessionId` is omitted. |
| `createSessionIfMissing` | `boolean` | No | Automatically create a session for the resolved project if none exists (default `true`). |
| `sessionTitle` | `string` | No | Optional title when auto-creating a new project session. |
| `model` | `string` | No | Gemini or multi-agent model identifier. Defaults to `gemini-4-neon` (or the parent task model over internal MCP). |
| `effort` | `string` | No | Reasoning effort level (`low`, `medium`, `high`, `max`). |
| `thinkingBudget` | `number` | No | Thinking token budget (`0` disables thinking output; default `4096`). |
| `clientRequestId` | `string` | No | Optional idempotency key to prevent duplicate enqueueing. |

Example call:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "agent_enqueue_task",
    "arguments": {
      "prompt": "Run git_pull in repos/up and summarize the latest commits.",
      "model": "gemini-4-neon",
      "thinkingBudget": 4096
    }
  }
}
```

### `agent_list_queue`

Lists running, queued, and recent tasks ordered by queue position and timestamp.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `sessionId` | `string` | No | Filter tasks by session ID. |
| `project` | `string` | No | Filter tasks by project name or directory substring. |
| `status` | `string` | No | Filter by `active` (`running` + `queued`), `queued`, `running`, `completed`, `failed`, `cancelled`, or `all` (default `all`). |
| `limit` | `number` | No | Maximum number of tasks to return (default `50`, max `200`). |

### `agent_get_task`

Returns the full record for a single task, including its persisted stream events (`thought_delta`, `tool_call`, `tool_result`, `content_delta`, `file_ref`, `steering`, `status`) and steering history.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `taskId` | `string` | Yes | Task identifier (for example, `tsk_cf782723f8eb`). |

### `agent_reorder_queue`

Reorders pending `queued` tasks according to the supplied array of task IDs. Running or finished tasks are unaffected.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `orderedIds` | `string[]` | Yes | Task IDs in desired execution order. |

### `agent_steer_task`

Attaches a live steering note to a `running` or `queued` task. The runner injects pending steerings between tool turns or before completing the final turn.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `taskId` | `string` | Yes | Target running or queued task ID. |
| `message` | `string` | Yes | Steering instruction to apply. |

### `agent_cancel_task`

Cancels a `running` task by aborting its active stream (and advancing the queue to the next pending item) or deletes a `queued` task outright.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `taskId` | `string` | Yes | Target task ID. |

### `agent_requeue_task`

Cancels a running task or deletes a queued task through the single-writer `QueueManager`, then immediately re-enqueues it with optional updated `model`, `effort`, `prompt`, `sessionId`, `thinkingBudget`, or `clientRequestId`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `taskId` | `string` | Yes | Original task ID (`tsk_...`). |
| `prompt` | `string` | No | Replacement prompt (defaults to original task prompt). |
| `sessionId` | `string` | No | Replacement session ID (defaults to original session). |
| `model` | `string` | No | Model override. |
| `effort` | `string` | No | Effort override (e.g. `high`). |
| `thinkingBudget` | `number` | No | Thinking token budget override. |
| `clientRequestId` | `string` | No | Idempotency key for the re-enqueued task. |

### `workspace_list_files`

Lists files and directories inside the sandboxed remote workspace. Paths escaping the workspace root or traversing symlinks outside the root are rejected.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | `string` | No | Relative directory path inside the workspace. Omit or pass `""` for the workspace root. |

### `workspace_read_file`

Reads a text or code file inside the workspace (up to 2 MB) and returns both file metadata (`entry`) and UTF-8 `content`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | `string` | Yes | Relative path to the file. |

### `workspace_write_file`

Creates or overwrites a text or code file inside the workspace, creating parent directories as needed.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `path` | `string` | Yes | Relative file path. |
| `content` | `string` | Yes | Complete UTF-8 file content. |

### `daemon_status`

Returns daemon health (`status`, `startedAt`), vault lock state (`unlocked`, `unlockedBy`, `unlockedAt`, `authorizedClients`), `activeTaskId`, and `queueCount`. Takes no parameters.

### `steam_status`

Inspects the Steamworks SDK redistributables, Linux `steamcmd` executable, cached `ConnectCache` login state, Tier 1/2 native base-binary cache, GitHub Actions self-hosted runner status, and live Steamworks app branches and depots via `+app_info_print`.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `appId` | `string` | No | Steam AppID (defaults to `MILO_STEAM_APP_ID`). |
| `account` | `string` | No | Steam builder account name (defaults to `MILO_STEAM_ACCOUNT`). |
| `repo` | `string` | No | GitHub repository slug (defaults to `MILO_STEAM_REPO`). |
| `querySteamworks` | `boolean` | No | Query live Steamworks branches and depots via `steamcmd` (default `true`). |

### `steam_list_runs`

Lists recent GitHub Actions runs for the `Steam Distribution` workflow (`databaseId`, `displayTitle`, `status`, `conclusion`, `event`, `headBranch`, `headSha`, `createdAt`, `updatedAt`, `url`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `repo` | `string` | No | GitHub repository slug (defaults to `MILO_STEAM_REPO`). |
| `workflow` | `string` | No | Workflow filename (default `steam-distribution.yml`). |
| `limit` | `number` | No | Maximum runs to return (default `10`, max `30`). |

### `steam_trigger_deploy`

Triggers the GitHub Actions `Steam Distribution` workflow via `workflow_dispatch`. Defaults to dry-run preview (`deployToInternal: false`) and reuses cached Tier 1/2 native binaries (`forceNativeRebuild: false`). Refuses `deployToInternal: true` when no cached SteamCMD login token exists.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `repo` | `string` | No | GitHub repository slug (defaults to `MILO_STEAM_REPO`). |
| `workflow` | `string` | No | Workflow filename (default `steam-distribution.yml`). |
| `ref` | `string` | No | Git branch or tag to build (default `main`). |
| `deployToInternal` | `boolean` | No | Upload and SetLive on the private `internal` branch (default `false`). |
| `forceNativeRebuild` | `boolean` | No | Force rebuilding Tier 1/2 Rust base binaries even when cached (default `false`). |

## Local Stdio MCP Bridge

Most desktop MCP clients communicate over newline-delimited JSON-RPC on `stdin`/`stdout` rather than HTTPS with client certificates. The `mcp-bridge/` workspace translates stdio frames into authenticated TLS 1.3 mTLS requests to `POST /mcp`.

### Environment Variables

| Variable | Description |
| --- | --- |
| `MILO_REMOTE_URL` | Base URL of the Milo daemon, such as `https://<server-ip>:8443`. |
| `MILO_CA_CERT` | Path to the local private Root CA certificate (`ca.crt`). |
| `MILO_CLIENT_CERT` | Path to the PC client certificate (`pc-mcp.crt`). |
| `MILO_CLIENT_KEY` | Path to the PC client private key (`pc-mcp.key`). |
| `MILO_UNLOCK_KEY_FILE` | Path to the PC's certificate-bound unlock key (`pc-mcp.unlock`). |
| `MILO_2FA_TOKEN` | *(Optional)* Verified 2FA session token forwarded as `X-Milo-2FA-Token` when 2FA is enabled with MCP enforcement. |
| `MILO_2FA_CODE` | *(Optional)* Single-use 6-digit TOTP or recovery code forwarded as `X-Milo-2FA-Code`. |

*(Legacy `AGY_*` variable names remain supported as automatic fallbacks.)*

## Repository & Project Automation Tools

In addition to the core queue and workspace file tools, Milo exposes five dedicated MCP tools for cloning Git repositories into the remote workspace, automatically discovering and registering projects, and creating general or project-scoped chat sessions:

![Milo Local MCP Repository and Project Auto-Sync Workflow](./images/guide-08-mcp-repo-project-sync.png)

| Tool | Required Args | Optional Args | Purpose |
| --- | --- | --- | --- |
| `workspace_add_repo` | `url` | `targetDir`, `branch`, `depth`, `projectName`, `autoAddProject` (default `true`), `pullIfExists` (default `true`) | Clone a Git repo (`https://`, `ssh://`, `git@`, or GitHub `owner/repo` shorthand) safely inside the workspace (default `repos/<name>`), update if already cloned, and automatically register it as a Milo project. |
| `project_auto_sync` | none | `scanDir` (default `repos`), `maxDepth` (1-4, default `2`), `includeNonGit` (default `false`) | Scan workspace directories for Git repositories and automatically register every unregistered repository as a Milo project, broadcasting real-time `sessions_updated` SSE updates to mobile clients. |
| `project_add` | `directory` | `name`, `createIfMissing` (default `false`) | Idempotently register a workspace directory as a Milo project (deriving `name` from the leaf folder if omitted). |
| `project_list` | none | none | Return all currently registered Milo projects and their workspace directories. |
| `session_list` | none | `project`, `projectId`, `limit` | List registered Milo sessions and projects with parent branch lineage, branch counts, and live running/queued task counts. |
| `session_create` | none | `projectId`, `projectName`, `projectDirectory`, `createProjectIfMissing`, `title` | Create a new chat session bound to a project, auto-resolved from `projectName`/`projectDirectory`, or as a top-level **General (No Project)** session when omitted. |
| `session_branch` | `sessionId` | `title`, `fromTaskId`, `prompt`, `model`, `effort`, `liveSearch`, `thinkingBudget` | Fork an existing session under the same project, inheriting conversation context up to the branch point, and optionally enqueue a new prompt immediately. |
| `session_inject_message` | `targetSessionId`, `message` | `sourceSessionId`, `mode` (`auto` \| `steer_only` \| `enqueue`) | Deliver a compact, anti-loop/anti-bloat guarded cross-session steering or handoff message into a sibling session without blocking. Set `MILO_SESSION_ID` in `mcp-bridge` to automatically attach `X-Milo-Session-Id` provenance headers. |

## Single-Writer Internal MCP Gateway (CLI Agents)

Milo enforces a strict **single-writer** architecture for `daemon.sqlite`: only the live Milo daemon (`QueueManager` + `DaemonDatabase`) mutates SQLite, broadcasts SSE events, and manages active worker abort controllers.

- **Native API runner (`AgentRunner`)**: invokes single-writer session/queue tools directly in-process via `QueueManager`.
- **External CLI agents (`Codex CLI`, `Claude Code CLI`, `OpenCode`, `Gemini CLI`)**: the daemon binds an ephemeral loopback-only HTTP MCP server (`127.0.0.1:<port>/mcp`, `InternalMcpGateway`) backed by the exact same `McpHandler` -> `QueueManager` instance.
- Before each task starts, `QueueManager` issues a short-lived, RAM-only 256-bit Bearer token (`InternalMcpLease`) scoped strictly to `INTERNAL_AGENT_MCP_TOOLS` (with self-cancel protection and per-task enqueue limits) and revokes it immediately in `finally` when the task finishes:
  - **Codex CLI**: receives `[mcp_servers.milo]` in its ephemeral `config.toml` + `MILO_INTERNAL_MCP_TOKEN` in the app-server environment.
  - **Claude Code CLI**: receives an ephemeral `0600` `--mcp-config` JSON file cleaned up on exit.
  - **OpenCode**: receives `OPENCODE_CONFIG_CONTENT` with the remote `milo` MCP entry plus `MILO_INTERNAL_MCP_URL` / `MILO_INTERNAL_MCP_TOKEN`.
  - **Gemini CLI**: receives `MILO_INTERNAL_MCP_URL` / `MILO_INTERNAL_MCP_TOKEN` in the process environment.

### Example: Clone a Repository & Auto-Add All Projects

```json
{
  "jsonrpc": "2.0",
  "id": 20,
  "method": "tools/call",
  "params": {
    "name": "workspace_add_repo",
    "arguments": {
      "url": "KennethanCeyer/upcom",
      "depth": 1,
      "autoAddProject": true
    }
  }
}
```

```json
{
  "jsonrpc": "2.0",
  "id": 21,
  "method": "tools/call",
  "params": {
    "name": "project_auto_sync",
    "arguments": {
      "scanDir": "repos",
      "maxDepth": 2
    }
  }
}
```

### Client Registration Example

Add an entry to `~/.gemini/config/mcp_config.json` (or your MCP client's server configuration):

```json
{
  "mcpServers": {
    "milo": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/milo/mcp-bridge/dist/index.js"],
      "disabled": false,
      "env": {
        "MILO_REMOTE_URL": "https://<server-ip>:8443",
        "MILO_CA_CERT": "/home/<user>/.milo/ca/ca.crt",
        "MILO_CLIENT_CERT": "/home/<user>/.milo/clients/pc-mcp.crt",
        "MILO_CLIENT_KEY": "/home/<user>/.milo/clients/pc-mcp.key",
        "MILO_UNLOCK_KEY_FILE": "/home/<user>/.milo/clients/pc-mcp.unlock"
      }
    }
  }
}
```

You can verify the bridge directly from a shell:

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' | \
  MILO_REMOTE_URL="https://<server-ip>:8443" \
  MILO_CA_CERT="$HOME/.milo/ca/ca.crt" \
  MILO_CLIENT_CERT="$HOME/.milo/clients/pc-mcp.crt" \
  MILO_CLIENT_KEY="$HOME/.milo/clients/pc-mcp.key" \
  MILO_UNLOCK_KEY_FILE="$HOME/.milo/clients/pc-mcp.unlock" \
  node mcp-bridge/dist/index.js
```

### Error Handling in the Bridge

- Malformed JSON lines on `stdin` return JSON-RPC error `-32700` (`Parse error`).
- Transport errors or non-2xx HTTP responses (such as `HTTP 403` for a revoked client certificate) return JSON-RPC error `-32000` with the HTTP status and message.
- HTTP `202` responses to notifications produce no `stdout` line, matching the JSON-RPC 2.0 specification.
