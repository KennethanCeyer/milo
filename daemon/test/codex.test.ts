import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { listCodexModels, projectPermissions } from '../src/agent/codex.js';
import { AgentRunner } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault, saveVaultFile } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';

it.skipIf(process.platform !== 'linux')('scopes Git writes to real repositories and proxies only HTTPS GitHub origins', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-policy-'));
  const git = path.join(root, '.git');
  try {
    const globalFile = path.join(root, '.gitconfig');
    fs.writeFileSync(globalFile, '[user]\nname = Test\nemail = test@example.invalid\n[credential]\nhelper = private-helper\n');
    vi.stubEnv('HOME', root);
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalFile);
    const noRepo = projectPermissions();
    expect(noRepo).toContain('enabled = false');
    expect(projectPermissions(root)).toBe(noRepo);
    fs.writeFileSync(git, 'gitdir: ../sibling/.git');
    expect(projectPermissions(root)).toBe(noRepo);
    fs.unlinkSync(git);
    fs.mkdirSync(path.join(git, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main');
    const origin = (url: string) => {
      fs.writeFileSync(path.join(git, 'config'), '[remote "origin"]\nurl = ' + url + '\n');
      return projectPermissions(root);
    };
    const policy = origin('https://github.com/org/project.git');
    expect(policy).toContain('".git" = "write"');
    expect(policy).toContain('".git/config" = "read"');
    expect(policy).toContain('".git/hooks" = "read"');
    expect(policy).toContain('GIT_AUTHOR_EMAIL = "test@example.invalid"');
    expect(policy).not.toContain('private-helper');
    expect(policy).toContain('network_proxy = true');
    expect(policy).toContain('"github.com" = "allow"');
    for (const url of ['https://github.com.invalid/org/repo', 'https://secret@github.com/org/repo', 'file:///tmp/repo']) {
      expect(origin(url)).toContain('enabled = false');
    }
    fs.symlinkSync(root, path.join(git, 'hooks'));
    expect(origin('https://github.com/org/repo')).toBe(noRepo);
    const child = path.join(root, 'child');
    fs.mkdirSync(child);
    fs.symlinkSync(git, path.join(child, '.git'));
    expect(projectPermissions(child)).toBe(noRepo);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('saves CLI rotations encrypted, removes the old PC credential and keeps device access', () => {
  const root = fs.mkdtempSync('/dev/shm/milo-auth-test-');
  const file = path.join(root, 'vault.json');
  const cache = path.join(root, 'auth.json');
  const fp = 'b'.repeat(64);
  const mobile = 'c'.repeat(64);
  const { vault, clientUnlockKeys: keys } = createEncryptedVault('test-gemini-secret', [
    { label: 'pc', fingerprint: fp }, { label: 'phone', fingerprint: mobile }
  ]);
  new RuntimeKeyVault(vault).importCodex(fp, keys.pc, {
    accessToken: 'old.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.token', chatgptAccountId: 'user'
  });
  saveVaultFile(file, vault);
  const login = (refresh: string) => Buffer.from(JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: 'user', access_token: 'secret-access', refresh_token: refresh }
  }));
  try {
    const runtime = RuntimeKeyVault.fromFile(file);
    expect(() => runtime.bindServerLogin(fp, keys.phone, login('first-secret'))).toThrow();
    expect(() => runtime.bindServerLogin(fp, keys.pc, Buffer.from('bad cache'))).toThrow();
    runtime.bindServerLogin(fp, keys.pc, login('first-secret'));
    expect(runtime.getStatus().codexServerLogin).toBe(true);
    expect(() => runtime.getCodexAuth()).toThrow(/locked/);
    runtime.unlock(mobile, keys.phone);
    const session = runtime.getCodexAuth();
    if (!('open' in session)) throw Error('Unexpected PC credential');
    const close = session.open(root);
    expect(fs.statSync(cache).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(cache)).toEqual(login('first-secret'));
    fs.writeFileSync(cache, login('rotated-secret'));
    runtime.lock();
    close();
    fs.unlinkSync(cache);
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/"encryptedCodex":|secret/);
    const restarted = RuntimeKeyVault.fromFile(file);
    restarted.unlock(fp, keys.pc);
    expect(restarted.getDecryptedKey()).toBe('test-gemini-secret');
    const updated = restarted.getCodexAuth();
    if (!('open' in updated)) throw Error('Missing server login');
    const finish = updated.open(root);
    expect(fs.readFileSync(cache)).toEqual(login('rotated-secret'));
    finish();
    restarted.lock();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('isolates Codex, streams once, hides tool output, and relocks after the queue drains', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-test-'));
  const db = new DaemonDatabase(path.join(root, 'tasks.sqlite'));
  const cli = path.join(root, 'mock-codex');
  try {
    fs.writeFileSync(cli, `#!/usr/bin/env node
const emit = data => console.log(JSON.stringify(data))
const event = (method, params) => emit({ method, params: { threadId: 'thread', ...params } })
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line)
  if (method === 'initialized') return
  if (method === 'account/login/start' && !params.accessToken.endsWith('private-token')) process.exit(1)
  if (method === 'model/list') return emit({ id, result: {
    data: [{ model: params.cursor ? 'future' : 'gpt-6.3-astra', defaultReasoningEffort: 'persistent',
      supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] }],
    nextCursor: params.cursor ? null : 'page2'
  } })
  if (method === 'thread/start') {
    if (params.model !== 'gpt-6.3-astra') process.exit(4)
    if (!params.ephemeral || params.permissions !== 'milo' || !params.cwd.endsWith('/project')) process.exit(2)
    return emit({ id, result: { thread: { id: 'thread' } } })
  }
  emit({ id, result: {} })
  if (method !== 'turn/start') return
  if (params.model !== 'gpt-6.3-astra' || params.effort !== 'persistent' || JSON.stringify([process.argv, process.env, params]).includes('private-token')) process.exit(3)
  event('turn/started', { turn: { id: 'turn' } })
  event('item/started', { item: { type: 'commandExecution', command: 'private-command' } })
  event('item/completed', { item: { type: 'commandExecution', status: 'completed', aggregatedOutput: 'private-output' } })
  event('item/agentMessage/delta', { itemId: 'answer', delta: 'Hello' })
  event('item/completed', { item: { type: 'agentMessage', id: 'answer', text: 'Hello' } })
  event('turn/completed', { turn: { status: 'completed' } })
})`, { mode: 0o700 });
    vi.stubEnv('AGY_CODEX_BIN', cli);
    const fp = 'f'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault('gemini-secret', [{ label: 'pc', fingerprint: fp }]);
    const runtime = new RuntimeKeyVault(vault);
    runtime.importCodex(fp, clientUnlockKeys.pc, {
      accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.private-token',
      chatgptAccountId: 'test-account'
    });
    runtime.unlock(fp, clientUnlockKeys.pc);
    const workspace = new WorkspaceManager(path.join(root, 'project'));
    const queue = new QueueManager({ db, vault: runtime, runner: new AgentRunner({ workspace }) });
    const catalog = await listCodexModels(runtime.getCodexAuth());
    expect(catalog.map(m => m.id)).toEqual(['codex:gpt-6.3-astra', 'codex:future']);
    const task = queue.enqueue({ model: catalog[0].id, prompt: 'test', clientCn: 'pc', effort: 'persistent' });
    await queue.waitForIdle();
    const detail = db.getTaskDetail(task.id)!;
    expect(detail.status).toBe('completed');
    expect(detail.effort).toBe('persistent');
    expect(detail.events.filter(e => e.type === 'content_delta').map(e => e.payload.text)).toEqual(['Hello']);
    expect(JSON.stringify(detail)).not.toMatch(/private-|test-account|gemini-secret/);
    expect(runtime.isUnlocked()).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')('resets Codex inactivity timer while streaming and preserves rate-limit reset windows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-codex-inactivity-'));
  const db = new DaemonDatabase(path.join(root, 'tasks.sqlite'));
  const cli = path.join(root, 'mock-codex-stream');
  try {
    fs.writeFileSync(cli, `#!/usr/bin/env node
const emit = data => console.log(JSON.stringify(data))
const event = (method, params) => emit({ method, params: { threadId: 'thread', ...params } })
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line)
  if (method === 'initialized') return
  if (method === 'thread/start') return emit({ id, result: { thread: { id: 'thread' } } })
  if (method === 'turn/start' && params.input[0].text.includes('RATE_LIMIT')) {
    return emit({ id, error: { code: 429, message: 'HTTP 429 usageLimit reached. Resets in 2 hours, 15 minutes.' } })
  }
  emit({ id, result: {} })
  if (method !== 'turn/start') return
  event('turn/started', { turn: { id: 'turn' } })
  // Stream 4 chunks spaced 120ms apart (> 300ms total) while inactivity timeout is 260ms
  let step = 0
  const iv = setInterval(() => {
    step += 1
    if (step <= 4) {
      event('item/agentMessage/delta', { itemId: 'ans', delta: 'part' + step + ' ' })
    } else {
      clearInterval(iv)
      event('item/completed', { item: { type: 'agentMessage', id: 'ans', text: 'part1 part2 part3 part4 ' } })
      event('turn/completed', { turn: { status: 'completed' } })
    }
  }, 120)
})`, { mode: 0o700 });
    vi.stubEnv('MILO_CODEX_BIN', cli);
    vi.stubEnv('MILO_CLI_INACTIVITY_TIMEOUT_MS', '260');
    const fp = 'e'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault('gemini-secret', [{ label: 'pc', fingerprint: fp }]);
    const runtime = new RuntimeKeyVault(vault);
    runtime.importCodex(fp, clientUnlockKeys.pc, {
      accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.tok',
      chatgptAccountId: 'acct'
    });
    runtime.unlock(fp, clientUnlockKeys.pc);
    const workspace = new WorkspaceManager(path.join(root, 'project'));
    const runner = new AgentRunner({ workspace });
    const chunks: string[] = [];
    const noopCb = {
      onThoughtDelta: () => {},
      onContentDelta: (t: string) => chunks.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onFileRef: () => {},
      consumePendingSteerings: () => [],
      onSteeringApplied: () => {}
    };
    await runner.runTask({
      model: 'codex:gpt-6.3-astra',
      prompt: 'STREAM_LONG',
      thinkingBudget: 0,
      codexAuth: runtime.getCodexAuth(),
      signal: new AbortController().signal,
      callbacks: noopCb
    });
    expect(chunks.join('')).toContain('part4');

    await expect(runner.runTask({
      model: 'codex:gpt-6.3-astra',
      prompt: 'RATE_LIMIT',
      thinkingBudget: 0,
      codexAuth: runtime.getCodexAuth(),
      signal: new AbortController().signal,
      callbacks: noopCb
    })).rejects.toThrow(/Codex usage limit reached \(Resets in 2 hours, 15 minutes\)/);
  } finally {
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
