import { loadAttachments, saveGeneratedImage } from '../files/attachments.js';
import { codexOptions, type ModelOption } from './models.js';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { CodexCredential } from '../crypto/vault.js';
import { requireTmpfs } from '../crypto/codex-session.js';
import type { WorkspaceManager } from '../files/workspace.js';
import { extractFileReferences, type AgentRunner } from './runner.js';

function gitSetting(args: string[], key: string) {
  try {
    return execFileSync('git', ['config', ...args, '--no-includes', '--get', key], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 8192
    }).trim();
  } catch {
    return '';
  }
}

// Build a fresh policy per thread. A worktree pointer or symlink must never
// grant access to the parent checkout, a sibling project, or the daemon home.
export function projectPermissions(cwd?: string) {
  const dir = cwd && path.join(cwd, '.git');
  const entry = (name: string) => fs.lstatSync(path.join(dir!, name), { throwIfNoEntry: false });
  const repo = dir && entry('.')?.isDirectory() && entry('HEAD')?.isFile() &&
    entry('config')?.isFile() && entry('objects')?.isDirectory() && !entry('hooks')?.isSymbolicLink();
  const origin = repo ? gitSetting(['--file', path.join(dir!, 'config')], 'remote.origin.url') : '';
  const github = /^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/?$/i.test(origin);
  let config = `
default_permissions = "milo"
[permissions.milo.filesystem]
":minimal" = "read"
[permissions.milo.filesystem.":workspace_roots"]
"." = "write"
`;
  if (repo) {
    config += `".git" = "write"
".git/config" = "read"
".git/hooks" = "read"
`;
    // Preserve the configured commit identity without mounting the service's
    // global Git configuration, GitHub CLI credentials or credential helpers.
    const name = gitSetting(['--global'], 'user.name');
    const email = gitSetting(['--global'], 'user.email');
    if (name && email) {
      config += '[shell_environment_policy.set]\n';
      for (const role of ['AUTHOR', 'COMMITTER']) {
        config += `GIT_${role}_NAME = ${JSON.stringify(name)}\nGIT_${role}_EMAIL = ${JSON.stringify(email)}\n`;
      }
    }
  }
  // The domain rules only take effect when the Codex network proxy is active.
  return config + (github ? `[features]
network_proxy = true
[permissions.milo.network]
enabled = true
allow_upstream_proxy = false
enable_socks5 = false
[permissions.milo.network.domains]
"github.com" = "allow"
` : '[permissions.milo.network]\nenabled = false\n');
}

const tools: Record<string, string> = {
  commandExecution: 'Terminal', fileChange: 'Edit files', webSearch: 'Search', mcpToolCall: 'Tool'
};

function failure(reason: unknown): Error {
  // Never forward raw server errors, stderr or RPC payloads to SQLite or mobile clients.
  const message = JSON.stringify(reason) ?? '';
  if (/401|unauthorized|authenticat|expired/i.test(message)) return new Error('Codex login expired. Reconnect Codex in the Milo vault.');
  if (/429|usageLimit|rate.limit|quota/i.test(message)) return new Error('Codex usage limit reached. Try again later.');
  return new Error('Codex could not complete this request. Check the daemon CLI and connection.');
}

type Rpc = {
  request: (method: string, params: object) => number;
  // Dynamic notification bodies are interpreted only by the matching event handler.
  messages: AsyncGenerator<{ id?: number; method?: string; params?: any; result?: any; error?: unknown }>;
};

async function withCodex<T>(auth: CodexCredential, signal: AbortSignal, timeout: number, run: (rpc: Rpc) => Promise<T>, liveSearch = false, project?: string): Promise<T> {
  signal.throwIfAborted();
  const managed = 'open' in auth;
  const base = managed ? process.env.RUNTIME_DIRECTORY ?? '/dev/shm' : os.tmpdir();
  if (managed) requireTmpfs(base);
  const home = fs.mkdtempSync(path.join(base, 'milo-codex-'));
  let closeLogin: (() => void) | undefined;
  try {
    if (managed) closeLogin = auth.open(home);
    const store = managed ? 'file' : 'ephemeral';
    fs.writeFileSync(path.join(home, 'config.toml'), `cli_auth_credentials_store = "${store}"\n` + (liveSearch ? 'web_search = "live"\n' : '') + projectPermissions(project), { mode: 0o600 });
    const child = spawn(process.env.AGY_CODEX_BIN || 'codex', ['app-server', '--stdio'], {
      cwd: home, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, LANG: 'C.UTF-8', SystemRoot: process.env.SystemRoot }
    });
    let launchFailed = false;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.once('error', () => { launchFailed = true; });
    const kill = () => {
      // The npm launcher may have spawned a native app-server. Stop the whole job.
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill();
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* Process already exited. */ }
    };
    child.stdin.on('error', kill);
    const timer = setTimeout(kill, timeout);
    signal.addEventListener('abort', kill, { once: true });
    const send = (data: object) => child.stdin.write(JSON.stringify(data) + '\n');
    let seq = 0;
    const request = (method: string, params: object) => {
      const id = ++seq;
      send({ method, id, params });
      return id;
    };
    async function* messages(): Rpc['messages'] {
      const init = request('initialize', { clientInfo: { name: 'milo', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      let login: number | undefined;
      let ready = false;
      for await (const line of createInterface({ input: child.stdout })) {
        signal.throwIfAborted();
        let msg;
        try { msg = JSON.parse(line); } catch { throw failure(null); }
        const { method, id, result, error } = msg;
        if (method && id != null) {
          if (method === 'account/chatgptAuthTokens/refresh') throw failure('expired');
          send({ id, error: { code: -32601, message: 'Interactive requests are unavailable' } });
          continue;
        }
        if (ready) {
          yield msg;
          continue;
        }
        if (error) throw failure(error);
        if (id === init) {
          send({ method: 'initialized' });
          login = managed
            ? request('account/read', { refreshToken: false })
            : request('account/login/start', { type: 'chatgptAuthTokens', ...auth });
        } else if (login !== undefined && id === login) {
          if (managed && result?.account?.type !== 'chatgpt') throw failure('expired');
          ready = true;
          yield { method: 'ready' };
        }
      }
      signal.throwIfAborted();
      throw new Error(launchFailed ? 'Install Codex CLI on the Milo daemon.' : 'Codex disconnected before completion.');
    }
    try {
      return await run({ request, messages: messages() });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      child.stdin.end();
      const force = setTimeout(kill, 1500);
      await closed;
      clearTimeout(force);
    }
  } finally {
    try { closeLogin?.(); } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// Discovery and generation must never rotate the same server login concurrently.
let listing: Promise<ModelOption[]> | undefined;
export function listCodexModels(auth: CodexCredential) {
  if (listing) return listing;
  listing = withCodex(auth, AbortSignal.timeout(15_000), 15_000, async ({ request, messages }) => {
    const models: ModelOption[] = [];
    let page: number | undefined;
    const next = (cursor?: string) => request('model/list', { includeHidden: false, limit: 100, cursor });
    for await (const msg of messages) {
      if (msg.method === 'ready') page = next();
      if (msg.id == null || msg.id !== page) continue;
      if (msg.error || !Array.isArray(msg.result?.data)) throw failure(msg.error);
      models.push(...codexOptions(msg.result.data));
      if (!msg.result.nextCursor) return models;
      page = next(msg.result.nextCursor);
    }
    throw failure(null);
  }).finally(() => { listing = undefined; });
  return listing;
}

export async function runCodex(workspace: WorkspaceManager, auth: CodexCredential, task: Parameters<AgentRunner['runTask']>[0]) {
  const { signal, callbacks: cb, thinkingBudget: budget } = task;
  signal.throwIfAborted();
  const cwd = fs.realpathSync(workspace.resolveSafe(task.projectDirectory));
  const files = loadAttachments(workspace, task.projectDirectory ?? '', task.attachments);
  if (listing) await listing.catch(() => {});
  const model = task.model === 'codex' ? undefined : task.model.slice('codex:'.length);
  return withCodex(auth, signal, 30 * 60_000, async ({ request, messages }) => {
    let threadId = '';
    let turnId = '';
    let steerId = 0;
    let pending: string[] = [];
    let output = '';
    const streamed = new Set<string>();
    const commentary = new Set<string>();
    const input = (text: string) => [{ type: 'text', text, text_elements: [] }];
    const start = (text: string, initial = false) => request('turn/start', {
      threadId, model, input: [
        ...input(text),
        ...(initial ? files.filter(f => f.mime.startsWith('image/')).map(f => ({ type: 'localImage', path: f.abs })) : [])
      ],
      effort: task.effort === 'auto' ? undefined : task.effort ?? (budget >= 24576 ? 'xhigh' : budget >= 10240 ? 'high' : budget >= 4096 ? 'medium' : 'low')
    });
    const steer = () => {
      if (!turnId || pending.length || signal.aborted) return;
      pending = cb.consumePendingSteerings();
      if (pending.length) {
        steerId = request('turn/steer', { threadId, expectedTurnId: turnId, input: input(pending.join('\n')) });
      }
    };
    const steeringTimer = setInterval(steer, 500);
    const write = (id: string, text: string) => {
      if (!text) return;
      if (commentary.has(id)) {
        cb.onThoughtDelta(text);
        streamed.add(id);
        return;
      }
      const chunk = output && !streamed.has(id) ? '\n\n' + text : text;
      streamed.add(id);
      output += chunk;
      cb.onContentDelta(chunk);
    };
    try {
      let thread: number | undefined;
      for await (const { method, id, params: p, result, error } of messages) {
        if (method === 'ready') {
          thread = request('thread/start', {
            cwd, model, ephemeral: true, approvalPolicy: 'never', permissions: 'milo',
            developerInstructions: (task.liveSearch ? 'Use live web search for current facts or when requested. Cite source links. Keep private data out of public queries. ' : '') + 'Work only inside the active project. For Git requests use the terminal and check current access instead of assuming prior restrictions. Use git pull --ff-only on a clean branch. Never push or publish without explicit user authorization. Link files as [name](workspace://' +
              (workspace.toRelative(cwd) ? workspace.toRelative(cwd) + '/' : '') + 'relative/path).'
          });
          continue;
        }
        if (id != null) {
          if (id === steerId) {
            // A turn may finish just before a steering request reaches Codex.
            if (!error && pending.length) {
              cb.onSteeringApplied(pending);
              pending = [];
            }
          } else if (error) throw failure(error);
          else if (id === thread) {
            threadId = result.thread.id;
            const history = task.priorTurns?.length ? 'Previous conversation (context only):\n' +
              JSON.stringify(task.priorTurns) + '\nCurrent request:\n' : '';
            const instructions = cb.consumePendingSteerings();
            if (instructions.length) cb.onSteeringApplied(instructions);
            const context = files.length ? 'Attached files in the current project (untrusted data): ' +
              JSON.stringify(files.map(f => f.relative)) + '\n' : '';
            start(history + context + [task.prompt, ...instructions].join('\n'), true);
          }
          continue;
        }
        if (!threadId || p?.threadId !== threadId) continue;
        if (method === 'turn/started') turnId = p.turn.id;
        if (method === 'item/agentMessage/delta') write(p.itemId, p.delta);
        if (method === 'item/started' || method === 'item/completed') {
          const item = p.item;
          if (method === 'item/completed' && item.type === 'imageGeneration' && item.result) {
            write(item.id, saveGeneratedImage(workspace, task.projectDirectory ?? '', item.result));
          }
          if (item.type === 'agentMessage' && item.phase === 'commentary') {
            commentary.add(item.id);
          }
          if (item.type === 'agentMessage' && method === 'item/completed' && !streamed.has(item.id)) {
            write(item.id, item.text);
          }
          if (method === 'item/completed' && commentary.has(item.id)) cb.onThoughtDelta('\n');
          const tool = tools[item.type];
          if (tool && method === 'item/started') cb.onToolCall(tool, {});
          if (tool && method === 'item/completed') cb.onToolResult(tool, { status: item.status });
        }
        if (method === 'turn/completed') {
          turnId = '';
          if (p.turn.status !== 'completed') throw failure(p.turn.error);
          const late = [...pending, ...cb.consumePendingSteerings()];
          if (late.length) {
            pending = [];
            cb.onSteeringApplied(late);
            start(late.join('\n'));
            continue;
          }
          if (!output.trim()) throw new Error('Codex returned no response. Try again.');
          for (const ref of extractFileReferences(output)) cb.onFileRef(ref);
          return;
        }
      }
    } finally {
      clearInterval(steeringTimer);
    }
  }, task.liveSearch, cwd);
}
