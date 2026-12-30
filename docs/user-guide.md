# Milo Step-by-Step User Guide

This guide walks through every core workflow in **Milo**, from starting project-free General chats and organizing active projects on mobile to enabling optional two-factor authentication (2FA), tracking token usage and API costs, and automating remote workspace setup through the local MCP bridge. Every section pairs live annotated captures with numbered callouts so you can follow along without reading the source code first.

> [!NOTE]
> **Key capabilities covered in this guide**
> - **Federation node summary and OS execution badges**: See at a glance whether sessions and queued tasks execute locally on the **Cloud VM** or are delegated to a federated **macOS**, **Windows**, or **Linux** machine, with native OS icons across the home view, session header, inline queue banner, queue sheet, and turn headers.
> - **Top-level General Chat and smart home ordering**: Start standalone sessions at the top of the home view without creating a project. Projects with active sessions stay prioritized on top, while projects without sessions stay collapsed at the bottom by default.
> - **Auto-scrolled project picker**: Tapping `+` on any project or creating a new project inside the sheet automatically selects it and scrolls the option list straight into view.
> - **Token usage and estimated API cost dashboard**: Inspect total tokens, estimated API-key billing, share donut chart, and individually expandable breakdowns by model, project, or session.
> - **Optional two-factor authentication (2FA) and recovery**: Enable standard RFC 6238 TOTP (Google Authenticator, KeePassXC, KeePassDX) from top-right Settings, backed by 10 single-use salted recovery codes and local break-glass CLI reset.
> - **Local MCP workspace automation**: Clone repositories (`workspace_add_repo`) and bulk-register projects (`project_auto_sync`) directly from Claude Code, Codex, Gemini, or Cursor.

---

## Table of Contents

1. [Step 1: Home View, Federation Summary Bar, General Chat, and Collapsible Empty Projects](#step-1-home-view-federation-summary-bar-general-chat-and-collapsible-empty-projects)
2. [Step 2: New Session Sheet and Auto-Scrolled Project Picker](#step-2-new-session-sheet-and-auto-scrolled-project-picker)
3. [Step 3: Chat Stream, Think Trace, Effort Slider, and Inline Queue Controls](#step-3-chat-stream-think-trace-effort-slider-and-inline-queue-controls)
4. [Step 4: Sandboxed File Explorer, Code Editor, and Host Actions](#step-4-sandboxed-file-explorer-code-editor-and-host-actions)
5. [Step 5: Enable Optional 2FA in Top-Right Settings (Google Authenticator or KeePass)](#step-5-enable-optional-2fa-in-top-right-settings-google-authenticator-or-keepass)
6. [Step 6: Store 10 Single-Use Recovery Codes Safely](#step-6-store-10-single-use-recovery-codes-safely)
7. [Step 7: 2FA Verification Gate and Lost-Device Recovery](#step-7-2fa-verification-gate-and-lost-device-recovery)
8. [Step 8: Local MCP Repository Cloning and Project Auto-Sync](#step-8-local-mcp-repository-cloning-and-project-auto-sync)
9. [Step 9: Token Usage, Estimated API Cost, Share Chart, and Expandable Breakdown](#step-9-token-usage-estimated-api-cost-share-chart-and-expandable-breakdown)
10. [Step 10: Federation Execution Targets and OS Indicators](#step-10-federation-execution-targets-and-os-indicators)
11. [Frequently Asked Questions](#frequently-asked-questions)

---

## Step 1: Home View, Federation Summary Bar, General Chat, and Collapsible Empty Projects

Opening Milo lands on the **Sessions** home screen. A compact **Federation Summary Bar** at the top shows your local **Cloud VM** and any connected federated **macOS**, **Windows**, or **Linux** nodes along with live delegated task counts. Beneath it, **General (No project)** chats sit above **projects that have existing sessions** sorted by recent activity, while **projects without sessions** stay collapsed at the bottom by default.

![Step 1: Milo Home view showing federation node summary bar, top-level General sessions, federated session rows with OS badges, and collapsed empty projects group](./images/guide-01-home-general.png)

1. **Live Federation Node Summary Bar**: Displays every connected node (`Cloud VM`, `Mac Studio`, `Windows PC`, `Linux GPU`) with its OS icon, online/idle/offline indicator, and active or queued delegated task counts. On narrow mobile screens, node pills scroll horizontally on a single line without wrapping.
2. **Top-Level General Sessions (No Project)**: Start standalone conversations anchored at the workspace root (`/`) without creating or selecting a project. Each session row displays a compact execution host badge showing whether it runs locally on the Cloud VM or on a federated peer.
3. **Federated Session Rows with OS Icons**: Projects with active or federated sessions are prioritized directly below General with single-line OS badges (`Apple`, `Windows`, `Ubuntu`, `Cloud`) indicating where each session runs.
4. **Collapsible Empty Projects Group (Collapsed by Default)**: Projects with zero sessions are collected under `Projects without sessions` at the bottom and collapsed by default. Expand the section whenever you want to launch a first session in an idle project or clean up unused entries.

---

## Step 2: New Session Sheet and Auto-Scrolled Project Picker

When your workspace holds many projects, tapping `+` on any project or creating a new project inside the sheet automatically selects that project **and scrolls the project list straight to it** so you never have to scroll up and down to verify which scope is active.

![Step 2: New Session sheet with automatic project selection, auto-scroll into view, and active scope summary bar](./images/guide-02-new-session-autoscroll.png)

1. **Add Project Inline (`+ New Project`)**: Pick an existing workspace folder or create a new directory to register a project. Returning to the sheet immediately selects the new project and scrolls it into view.
2. **Automatic Selection and Scroll Focus**: Even when tapping `+` on a project near the bottom of a long list, the picker viewport scrolls directly to the highlighted item. **General (No Project)** remains pinned at the top of the list whenever you want a project-free session.
3. **Active Selection Summary Bar**: Displays the currently selected scope (General or project name and relative path) regardless of list scroll position.
4. **Start Session (`Start Session` / `Start General Chat`)**: Session titles are optional; leave the field blank to name the session automatically from your first prompt.

---

## Step 3: Chat Stream, Think Trace, Effort Slider, and Inline Queue Controls

Inside a session, Milo runs tasks sequentially per session on the remote daemon while running different sessions in parallel. Closing the browser or locking your phone never interrupts active execution.

![Step 3: Live chat stream with collapsible think trace, workspace file links, reasoning effort slider, and inline task queue](./images/guide-03-chat-stream-controls.png)

1. **Collapsible Live Think and Tool Trace**: Streams live reasoning summaries and workspace tool calls (`read_file`, `edit_file`, `run_command`) inside a compact collapsible block.
2. **Clickable Workspace File Links**: Tap any `[filename](workspace://...)` citation inside an assistant response to jump directly to that file in the CodeMirror 6 editor or media viewer.
3. **Per-Model Reasoning Effort Slider**: Tune reasoning depth across supported levels (`Low`, `Medium`, `High`, `XHigh`, `Max`). Milo persists your last selected effort level per model.
4. **Inline Task Queue and Live Steer**:
   - Send follow-up prompts while a turn is running to append them to the session queue, or reorder queued items anytime.
   - Toggle **Steer** (or press `Ctrl+Enter`) to inject live steering guidance into an active run without losing context.
   - Use the paperclip button to attach up to 6 files (10 MB total), including images, PDFs, text, and source code.

---

## Step 4: Sandboxed File Explorer, Code Editor, and Host Actions

Open the **Files** tab or click any workspace link in chat to inspect and edit files safely inside the daemon workspace sandbox.

![Step 4: Workspace file explorer and CodeMirror 6 mobile editor with host actions queue and global settings button](./images/guide-04-explorer-editor.png)

1. **CodeMirror 6 Code Editor**: Supports syntax highlighting, touch scrolling, and direct save for Up, TypeScript, JavaScript, Python, Go, Rust, Lua, SQL, and LLVM IR files, alongside built-in image, audio, HTTP 206 Range video, and Klei `.tex` viewers.
2. **External Host Action Queue**: When an agent identifies an action that must run outside the sandbox (such as GCP IAM changes, Cloudflare DNS updates, or local workstation deploys), it appears in the top checklist badge with copy-ready commands and completion controls.
3. **Quick Security and Agent Settings**: Accessible from the top-right header across all tabs for 2FA, parallel session concurrency, vault unlock, web push alerts, and theme preferences.

---

## Step 5: Enable Optional 2FA in Top-Right Settings (Google Authenticator or KeePass)

Milo enforces mutual TLS (mTLS) client certificates by default. On top of mTLS, you can optionally enable standard RFC 6238 **Two-Factor Authentication (TOTP)** using **Google Authenticator**, **KeePassXC**, **KeePassDX**, or any compatible authenticator app.

![Step 5: Top-right Settings sheet showing locally rendered TOTP QR code, KeePassXC URI copy button, and 6 digit verification handshake](./images/guide-05-settings-2fa-setup.png)

1. **Locally Rendered TOTP QR Code**:
   - Open top-right **Settings** -> **Two-Factor Auth (Optional)** -> **Set Up Two-Factor Auth**.
   - Scan the QR SVG with Google Authenticator, KeePassDX, 1Password, or Authy. QR codes are rendered locally on the daemon with zero external API calls.
2. **One-Click KeePassXC URI Copy**:
   - On desktop **KeePassXC** or **KeePass 2**, click **Copy KeePass URI** to copy the standard `otpauth://totp/...` URI and paste it directly into your entry's TOTP configuration, or use **Copy Secret** for manual Base32 entry.
3. **Live 6 Digit Verification Handshake**:
   - Enforcement activates only after you submit a valid live 6 digit code, preventing accidental lockout from a misconfigured authenticator.
   - Toggle **Require 2FA for MCP bridge** if you also want desktop MCP bridge requests gated by a 2FA token or TOTP code.
4. **Verify & Enable**: Activates TOTP enforcement immediately and displays 10 single-use recovery codes once in Step 6.

---

## Step 6: Store 10 Single-Use Recovery Codes Safely

Immediately after enabling 2FA (or regenerating backup codes), Milo generates **10 high-entropy 64-bit single-use recovery codes** and displays them **once only**.

![Step 6: One-time display of 10 single-use recovery codes with Copy All, Download .txt, and confirmation button](./images/guide-06-2fa-recovery-codes.png)

1. **10 High-Entropy Single-Use Codes (`XXXX-XXXX-XXXX-XXXX`)**: Plaintext recovery codes are never stored on the daemon; each code is hashed with a unique salt via `scrypt` and invalidated immediately upon use.
2. **Copy All**: Copy all 10 codes in one tap to paste into a KeePassXC secure note or encrypted vault.
3. **Download Offline Backup File (`Download .txt`)**: Save `milo-2fa-recovery-codes.txt` to encrypted offline storage.
4. **Confirm Backup Complete (`I Have Saved My Recovery Codes`)**: Permanently clears plaintext codes from the screen. You can rotate and reissue 10 fresh codes later from Settings after verifying a live TOTP code (which immediately invalidates all previous codes).

---

## Step 7: 2FA Verification Gate and Lost-Device Recovery

When 2FA is enabled, connecting from a new device or after a 12 hour certificate-bound 2FA session expires presents the **Two-Factor Verification** gate.

![Step 7: Two-Factor verification gate in recovery mode with single-use sign-in and lost-device reset options](./images/guide-07-2fa-gate-recovery.png)

1. **6 Digit TOTP or 16 Character Recovery Code**:
   - Enter a live 6 digit code from Google Authenticator or KeePass, or switch to recovery mode to enter a 16 character backup code.
   - Replayed TOTP codes within the same 30 second window are rejected automatically, and 5 consecutive failed attempts trigger exponential lockout (60s, 120s, up to 15 minutes).
2. **Sign In With Single-Use Recovery Code**: Consumes one recovery code immediately and issues a standard 12 hour certificate-bound 2FA session.
3. **Disable Lost 2FA & Re-Enroll**: If your authenticator device is permanently lost, consume one recovery code to safely disable 2FA, revoke all active 2FA sessions, and jump directly into Settings to enroll a replacement authenticator.
4. **Break-Glass Local CLI Recovery**: If both your authenticator device and all 10 recovery codes are lost, only an operator with local SSH/IAP access to the daemon host can disable 2FA via the break-glass CLI. See [Security and 2FA Architecture](./security-2fa.md) for the exact command sequence.

---

## Step 8: Local MCP Repository Cloning and Project Auto-Sync

Connecting desktop AI coding tools (Claude Code, Codex CLI, Gemini CLI, Cursor) through `mcp-bridge` lets you clone repositories and register Milo projects directly from your local editor or terminal.

![Step 8: Local MCP automation workflow for workspace_add_repo, project_auto_sync, project_add, and session_create](./images/guide-08-mcp-repo-project-sync.png)

### Local MCP Project and Session Tools

| MCP Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `workspace_add_repo` | Clone a Git repository under `repos/` (or pull if already present) and register a Milo project automatically | `url` (required: `owner/repo` shorthand or `https://`/`ssh://`/`git@`), `targetDir`, `branch`, `depth`, `projectName`, `autoAddProject` (default `true`), `pullIfExists` (default `true`) |
| `project_auto_sync` | Scan `repos/` (or a custom directory) for Git repositories and register all untracked projects in one call | `scanDir` (default `repos`), `maxDepth` (1-4, default `2`), `includeNonGit` |
| `project_add` | Idempotently register a specific workspace directory as a Milo project | `directory` (required), `name`, `createIfMissing` |
| `project_list` | List all registered Milo projects | None |
| `session_create` | Create a project session, or omit `projectId` to create a top-level **General** session | `projectId`, `projectDirectory`, `title` |

### Example Desktop Agent Prompts

- `Clone KennethanCeyer/upcom via Milo MCP and register it as a project automatically` -> invokes `workspace_add_repo` and updates the mobile UI project list immediately via SSE.
- `Scan repos/ in the Milo workspace and auto-add any unregistered projects` -> invokes `project_auto_sync`.
- `Create a project-free General session in Milo and outline today's release checklist` -> invokes `session_create({ title: "Release checklist" })` followed by `agent_enqueue_task`.

See [MCP Specification](./mcp.md) for full JSON-RPC schemas and client setup snippets.

---

## Step 9: Token Usage, Estimated API Cost, Share Chart, and Expandable Breakdown

Tap the **pie chart icon** in the top bar (or open **Settings -> View Token Usage & Estimated Cost**) to inspect real-time token totals and estimated USD billing recorded from live API `usageMetadata` responses.

![Step 9: Token Usage and Cost analytics sheet showing totals, share donut chart, expand-all toggle, and individual model breakdown](./images/guide-09-usage-cost-pie.png)

1. **Total Tokens and Estimated API Spend**: Filter across time ranges (`24h`, `7d`, `30d`, `All`) and credential sources (`All Sources`, `API Key`, `OAuth`) to monitor total tokens, input/output counts, and API-key billed spend.
2. **Share Donut Chart and Interactive Legend**: Switch between `Model`, `Project`, and `Session` dimensions and toggle `Tokens` vs `Cost` share in a flat SVG donut chart. Tapping any legend row expands its matching card below.
3. **Expand All or Collapse All**: Reveal detailed metrics for every item simultaneously or collapse back to a compact overview.
4. **Per-Item Collapsible Detail View**: Expand any model, project, or session row to inspect `Input`, `Output`, `Thinking`, and `Cached` tokens, turn counts, share percentages, and applied per-1M pricing (`$in/$out per 1M`). Deleting a project or session later preserves historical usage totals cleanly.

---

## Step 10: Federation Execution Targets and OS Indicators

When Milo runs tasks across both the local Cloud VM and federated workstations (**macOS**, **Windows**, or remote **Linux**), every surface clearly distinguishes where work executes using flat monochrome badges and native OS icons.

![Step 10: Federation execution host badges and OS icons across the queue sheet, running task card, and queued task list](./images/guide-10-federation-hosts.png)

1. **Connected Nodes and Delegated Load**: Both the **Sessions** home screen and the **Queue** sheet display the live Federation Summary Bar (`online` node ratio, active/queued delegated task count, and per-node status pills).
2. **Active Federated Execution Badge**: Tasks running on an external node display an inverted monochrome badge (`Federated, Mac Studio`, `Federated, Windows PC`, `Federated, Linux GPU`) paired with the target OS icon (`Apple`, `Windows`, `Ubuntu`, or `Cloud`). Local jobs default cleanly to `Local, Cloud VM`.
3. **Per-Task Queued OS & Node Badges**: Every queued card, completed history item, turn response header, live session header, and inline queue banner displays its non-wrapping execution host badge so you can reorder or steer work with full awareness of the target machine.

### Execution Host API and MCP Controls

- **Inspect connected nodes**: `GET /api/federation` (or MCP tool `federation_status`) returns the local Cloud VM node, connected federated peers, and active/queued counts.
- **Heartbeat a federated peer**: `POST /api/federation/peers/heartbeat` (or MCP tool `federation_register_peer`) registers or refreshes a peer with `peerId`, `hostName`, `hostOs` (`windows` | `macos` | `linux` | `cloud`), `status`, `arch`, and `agents`.
- **Delegate or reassign a task host**: Pass `executionTarget: "federated"`, `hostName`, `hostOs`, and `peerId` to `POST /api/queue`, `POST /api/sessions`, or MCP `agent_enqueue_task`, or update an existing task live via `PATCH /api/queue/:id/host`. Changes broadcast immediately over SSE (`federation_updated`, `queue_updated`, `sessions_updated`).

---

## Frequently Asked Questions

- **Why is a task queued in another project, and how many sessions can run in parallel?**
  - Tasks inside the **same session** always execute sequentially to protect conversation state, while **different sessions** execute in parallel.
  - The default maximum concurrency is **7 parallel sessions** (configurable from **1 to 16** in top-right **Settings -> Parallel Sessions** without restarting the daemon). Raising the limit immediately dispatches queued sessions.
  - Keep **Parallel Codex sessions** enabled in the same section to run Codex models across multiple projects simultaneously, or disable it if you want strict single-session OAuth token rotation.
- **What happens when an AGY model (for example Gemini Neon) hits its quota?**
  - The model you selected always runs first. On the first quota / usage-limit / 429 error, the same task is re-queued (never failed or skipped) on the next AGY candidate, by default `agy:claude-opus-5-5` then `agy:claude-sonnet-5-5`, and the task shows a short failover notice.
  - The exhausted model is skipped until its reported reset time, or for `MILO_AGY_PRIMARY_COOLDOWN_MS` (default 10 minutes) when no reset is reported. After that, new tasks try it again.
  - Set the candidate order with `MILO_AGY_FAILOVER_MODELS` (comma-separated, `none` disables failover). Network, 5xx, and stream-stall errors keep the normal same-model retry.
  - When every candidate is at quota, the task stays queued with a `quota_exhausted` status and an automatic retry time.
- **Can I keep using Milo with mTLS certificates only, without 2FA?**
  - Yes. 2FA is completely optional (`Off` by default) and can be enabled or disabled anytime from top-right Settings.
- **How does the local MCP bridge authenticate when 2FA is enabled?**
  - Leave `Require 2FA for MCP bridge` unchecked to allow unattended local mTLS MCP automation, or enable it and pass `AGY_2FA_TOKEN` / `AGY_2FA_CODE` in the MCP bridge environment.
- **Does deleting a project delete workspace source files?**
  - No. Deleting a project only removes the project group and associated session metadata from the Milo SQLite database; all Git repositories and files on disk remain untouched.
- **Can a project-free General session access files inside `repos/`?**
  - Yes. General sessions run at the workspace root (`/`), so the agent can inspect and coordinate work across any repository under `repos/<name>/...`.
