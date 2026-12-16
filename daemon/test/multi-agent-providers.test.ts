import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_PROVIDER_ORDER,
  detectBinaryPath,
  detectModelProvider,
  getEnvFirst,
  inspectProviders,
  isSafeModelSlug,
  providerDisplayName,
  resolveDefaultModel,
  stripProviderPrefix,
  validateModelId
} from '../src/agent/providers.js';
import {
  formatOpenCodeModelLabel,
  listAiderModels,
  listClaudeModels,
  listGeminiCliModels,
  listOpenCodeModels,
  parseAiderTokenLine,
  parseOpenCodeModelsOutput,
  runAider,
  runClaudeCode,
  runGeminiCli,
  runOpenCode
} from '../src/agent/cli-agents.js';
import { ModelCatalog } from '../src/agent/catalog.js';
import { AgentRunner } from '../src/agent/runner.js';
import { resolveModelPricing } from '../src/agent/usage.js';
import { createEncryptedVault, RuntimeKeyVault, saveVaultFile } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { saveAttachments } from '../src/files/attachments.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const tempDirs: string[] = [];

function mkTempDir(prefix = 'milo-agents-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mkExecScript(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Agent provider registry and neutral helpers', () => {
  it('detects, strips, validates, and labels models across all 6 providers', () => {
    expect(AGENT_PROVIDER_ORDER).toEqual(['codex', 'gemini', 'claude', 'opencode', 'gemini-cli', 'aider']);
    expect(detectModelProvider('gemini-4-neon')).toBe('gemini');
    expect(detectModelProvider('gemini:gemini-4-neon')).toBe('gemini');
    expect(detectModelProvider('codex')).toBe('codex');
    expect(detectModelProvider('codex:gpt-6.3-astra')).toBe('codex');
    expect(detectModelProvider('claude')).toBe('claude');
    expect(detectModelProvider('claude:claude-sonnet-4-6')).toBe('claude');
    expect(detectModelProvider('opencode')).toBe('opencode');
    expect(detectModelProvider('opencode:anthropic/claude-sonnet-4-5')).toBe('opencode');
    expect(detectModelProvider('gemini-cli')).toBe('gemini-cli');
    expect(detectModelProvider('gemini-cli:gemini-2.5-pro')).toBe('gemini-cli');
    expect(detectModelProvider('aider')).toBe('aider');
    expect(detectModelProvider('aider:claude-sonnet-4-5')).toBe('aider');

    expect(stripProviderPrefix('claude')).toBe('');
    expect(stripProviderPrefix('opencode:anthropic/claude-sonnet-4-5')).toBe('anthropic/claude-sonnet-4-5');
    expect(stripProviderPrefix('gemini-4-neon')).toBe('gemini-4-neon');

    expect(isSafeModelSlug('anthropic/claude-sonnet-4-5')).toBe(true);
    expect(isSafeModelSlug('../etc/passwd')).toBe(false);
    expect(isSafeModelSlug('foo//bar')).toBe(false);
    expect(isSafeModelSlug('foo/')).toBe(false);
    expect(isSafeModelSlug('bad model; rm -rf')).toBe(false);

    expect(() => validateModelId('')).toThrow(/empty/i);
    expect(() => validateModelId('claude')).not.toThrow();
    expect(() => validateModelId('opencode:anthropic/claude-sonnet-4-5')).not.toThrow();
    expect(() => validateModelId('claude:../escape')).toThrow(/Invalid Claude Code model/);
    expect(() => validateModelId('opencode:bad;cmd')).toThrow(/Invalid OpenCode model/);
    expect(providerDisplayName('claude')).toBe('Claude Code');
    expect(providerDisplayName('opencode')).toBe('OpenCode');
    expect(providerDisplayName('gemini')).toBe('Gemini');
  });

  it('resolves binaries via env overrides and PATH, and inspects live provider readiness', () => {
    const dir = mkTempDir();
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeClaude = mkExecScript(binDir, 'claude', 'process.exit(0);');
    const fakeOpenCode = mkExecScript(binDir, 'opencode', 'process.exit(0);');
    const fakeGeminiCli = mkExecScript(binDir, 'gemini', 'process.exit(0);');
    const fakeAider = mkExecScript(binDir, 'aider', 'process.exit(0);');
    const nonExec = path.join(binDir, 'not-exec');
    fs.writeFileSync(nonExec, 'plain', { mode: 0o644 });

    vi.stubEnv('MILO_PRIMARY_TEST', '  chosen  ');
    vi.stubEnv('AGY_LEGACY_TEST', 'legacy');
    expect(getEnvFirst(['MILO_PRIMARY_TEST', 'AGY_LEGACY_TEST'])).toBe('chosen');
    expect(getEnvFirst(['MISSING_A', 'AGY_LEGACY_TEST'])).toBe('legacy');
    expect(getEnvFirst(['MISSING_A'], 'fallback')).toBe('fallback');

    vi.stubEnv('MILO_CLAUDE_BIN', fakeClaude);
    expect(detectBinaryPath('claude', ['MILO_CLAUDE_BIN'])).toBe(fakeClaude);
    vi.stubEnv('MILO_CLAUDE_BIN', nonExec);
    expect(detectBinaryPath('claude', ['MILO_CLAUDE_BIN'])).toBeNull();
    vi.stubEnv('MILO_CLAUDE_BIN', binDir);
    expect(detectBinaryPath('claude', ['MILO_CLAUDE_BIN'])).toBeNull();
    vi.stubEnv('MILO_CLAUDE_BIN', 'claude');
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${binDir}`);
    expect(detectBinaryPath('claude', ['MILO_CLAUDE_BIN'])).toBe(fakeClaude);
    vi.stubEnv('MILO_CLAUDE_BIN', 'definitely-missing-bin-xyz');
    expect(detectBinaryPath('claude', ['MILO_CLAUDE_BIN'])).toBeNull();

    vi.stubEnv('MILO_CLAUDE_BIN', fakeClaude);
    vi.stubEnv('MILO_OPENCODE_BIN', fakeOpenCode);
    vi.stubEnv('MILO_GEMINI_CLI_BIN', fakeGeminiCli);
    vi.stubEnv('MILO_AIDER_BIN', fakeAider);
    vi.stubEnv('MILO_CODEX_BIN', path.join(dir, 'missing-codex'));
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-key');

    const readyList = inspectProviders({
      apiKeyConfigured: true,
      codexConfigured: true,
      providerKeyNames: ['anthropic']
    });
    expect(readyList.find((p) => p.id === 'gemini')?.available).toBe(true);
    expect(readyList.find((p) => p.id === 'codex')?.statusDetail).toContain('install Codex CLI');
    expect(readyList.find((p) => p.id === 'claude')).toMatchObject({ available: true, authSource: 'api_key' });
    expect(readyList.find((p) => p.id === 'opencode')).toMatchObject({ available: true, authSource: 'api_key' });
    expect(readyList.find((p) => p.id === 'gemini-cli')?.available).toBe(true);
    expect(readyList.find((p) => p.id === 'aider')?.available).toBe(true);

    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('MILO_CLAUDE_BIN', path.join(dir, 'missing-claude'));
    vi.stubEnv('MILO_OPENCODE_BIN', path.join(dir, 'missing-opencode'));
    vi.stubEnv('MILO_GEMINI_CLI_BIN', path.join(dir, 'missing-gemini'));
    vi.stubEnv('MILO_AIDER_BIN', path.join(dir, 'missing-aider'));
    const minimal = inspectProviders({ apiKeyConfigured: false, codexConfigured: false });
    expect(minimal.find((p) => p.id === 'gemini')?.available).toBe(false);
    expect(minimal.find((p) => p.id === 'codex')?.available).toBe(false);
    expect(minimal.find((p) => p.id === 'claude')?.available).toBe(false);
    expect(minimal.find((p) => p.id === 'opencode')).toMatchObject({ available: false, authSource: 'cli' });
    expect(minimal.find((p) => p.id === 'gemini-cli')).toMatchObject({ available: false, authSource: 'oauth' });
    expect(minimal.find((p) => p.id === 'aider')?.available).toBe(false);
  });
});

describe('CLI agents execution: Claude Code, OpenCode, Gemini CLI, and Aider', () => {
  it('runs Claude Code stream-json with thoughts, tools, file refs, usage, steering resume, and error mapping', async () => {
    const dir = mkTempDir();
    const ws = new WorkspaceManager(path.join(dir, 'ws'));
    const savedBatch = saveAttachments(ws, '', [
      { name: 'note.txt', data: Buffer.from('hello attachment').toString('base64') }
    ]);

    const fakeClaude = mkExecScript(
      dir,
      'fake-claude',
      `
      const args = process.argv.slice(2);
      const pIdx = args.indexOf('-p');
      const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
      const isResume = args.includes('--resume');
      if (prompt.includes('__MODE_401__')) {
        console.error('Error 401 unauthorized');
        process.exit(1);
      }
      if (prompt.includes('__MODE_429__')) {
        console.log(JSON.stringify({ type: 'result', is_error: true, result: '429 rate limit exceeded' }));
        process.exit(1);
      }
      if (prompt.includes('__MODE_EMPTY__')) {
        console.log(JSON.stringify({ type: 'result', is_error: false, result: '' }));
        process.exit(0);
      }
      if (prompt.includes('__MODE_RESULT_ONLY__')) {
        console.log('not json ignored');
        console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Block thought' }, { type: 'text', text: 'Block text' }] } }));
        console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Fallback result' }));
        process.exit(0);
      }
      if (prompt.includes('__MODE_FALLBACK__')) {
        console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Result only answer' }));
        process.exit(0);
      }
      if (prompt.includes('__MODE_HANG__')) {
        setTimeout(() => {}, 60000);
        return;
      }
      if (!isResume) {
        console.log(JSON.stringify({ type: 'system', session_id: 'ses-claude-1' }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Inspecting files...' } } }));
        console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 } } }));
        console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'Read', is_error: false }] } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done with [note.txt](workspace://milo-uploads/note.txt).' } } }));
        console.log(JSON.stringify({ type: 'result', session_id: 'ses-claude-1', is_error: false, result: 'Done', usage: { input_tokens: 120, output_tokens: 60, cache_read_input_tokens: 25, cache_creation_input_tokens: 5 } }));
      } else {
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Applied steering update.' } } }));
        console.log(JSON.stringify({ type: 'result', session_id: 'ses-claude-1', is_error: false, result: 'Applied steering update.' }));
      }
      `
    );

    vi.stubEnv('MILO_CLAUDE_BIN', fakeClaude);
    expect((await listClaudeModels()).length).toBeGreaterThan(0);

    const thoughts: string[] = [];
    const content: string[] = [];
    const tools: string[] = [];
    const results: string[] = [];
    const fileRefs: string[] = [];
    const usages: Array<{ provider: string; total: number }> = [];
    const appliedSteerings: string[][] = [];
    let steerCalls = 0;

    await runClaudeCode(ws, {
      prompt: 'Audit repo',
      model: 'claude:claude-sonnet-4-6',
      providerKeys: { anthropic: 'sk-ant-12345678' },
      thinkingBudget: 4096,
      effort: 'high',
      liveSearch: true,
      priorTurns: [{ prompt: 'Hi', answer: 'Hello' }],
      attachments: savedBatch.attachments,
      signal: new AbortController().signal,
      callbacks: {
        onThoughtDelta: (t) => thoughts.push(t),
        onContentDelta: (c) => content.push(c),
        onToolCall: (n) => tools.push(n),
        onToolResult: (n) => results.push(n),
        onFileRef: (f) => fileRefs.push(f),
        onUsage: (u, m) => usages.push({ provider: m.provider, total: u.totalTokens }),
        consumePendingSteerings: () => {
          steerCalls += 1;
          if (steerCalls === 1) return ['Initial steer'];
          if (steerCalls === 2) return ['Follow-up steer'];
          return [];
        },
        onSteeringApplied: (s) => appliedSteerings.push(s)
      }
    });

    expect(thoughts.join('')).toContain('Inspecting files');
    expect(content.join('')).toContain('Applied steering update');
    expect(tools).toContain('Read');
    expect(results).toContain('Read');
    expect(fileRefs).toContain('milo-uploads/note.txt');
    expect(usages[0]).toMatchObject({ provider: 'claude', total: 180 });
    expect(appliedSteerings).toEqual([['Initial steer'], ['Follow-up steer']]);

    // Assistant-block and result-only fallbacks
    const baseCb = () => ({
      onThoughtDelta: () => {},
      onContentDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onFileRef: () => {},
      consumePendingSteerings: () => [],
      onSteeringApplied: () => {}
    });

    await runClaudeCode(ws, {
      prompt: '__MODE_RESULT_ONLY__',
      model: 'claude',
      thinkingBudget: 1024,
      signal: new AbortController().signal,
      callbacks: baseCb()
    });

    await runClaudeCode(ws, {
      prompt: '__MODE_FALLBACK__',
      model: 'claude',
      thinkingBudget: 1024,
      signal: new AbortController().signal,
      callbacks: baseCb()
    });

    await expect(
      runClaudeCode(ws, { prompt: '__MODE_401__', model: 'claude', thinkingBudget: 1024, signal: new AbortController().signal, callbacks: baseCb() })
    ).rejects.toThrow(/authentication failed/i);

    await expect(
      runClaudeCode(ws, { prompt: '__MODE_429__', model: 'claude', thinkingBudget: 1024, signal: new AbortController().signal, callbacks: baseCb() })
    ).rejects.toThrow(/rate limit/i);

    await expect(
      runClaudeCode(ws, { prompt: '__MODE_EMPTY__', model: 'claude', thinkingBudget: 1024, signal: new AbortController().signal, callbacks: baseCb() })
    ).rejects.toThrow(/returned no response/i);

    // Abort running subprocess cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await expect(
      runClaudeCode(ws, { prompt: '__MODE_HANG__', model: 'claude', thinkingBudget: 1024, signal: ac.signal, callbacks: baseCb() })
    ).rejects.toThrow(/CANCELLED/);

    // Timeout running subprocess cleanly
    await expect(
      runClaudeCode(ws, { prompt: '__MODE_HANG__', model: 'claude', thinkingBudget: 1024, timeoutMs: 60, signal: new AbortController().signal, callbacks: baseCb() })
    ).rejects.toThrow(/timed out/i);

    // Missing binary
    vi.stubEnv('MILO_CLAUDE_BIN', path.join(dir, 'no-claude'));
    expect(await listClaudeModels()).toEqual([]);
    await expect(
      runClaudeCode(ws, { prompt: 'test', model: 'claude', thinkingBudget: 1024, signal: new AbortController().signal, callbacks: baseCb() })
    ).rejects.toThrow(/not installed/i);
  });

  it('runs OpenCode JSON streaming, dynamic model discovery, steering resume, and error paths', async () => {
    const dir = mkTempDir();
    const ws = new WorkspaceManager(path.join(dir, 'ws'));

    expect(formatOpenCodeModelLabel('anthropic/claude-sonnet-4-5')).toBe('Anthropic / Claude Sonnet 4 5');
    expect(
      parseOpenCodeModelsOutput('# comment\n\nanthropic/claude-sonnet-4-5\nanthropic/claude-sonnet-4-5\ninvalid line\nbad/../slug\nopenai/gpt-5\n')
    ).toHaveLength(2);

    const failFlag = path.join(dir, 'models-fail.flag');
    const fakeOpenCode = mkExecScript(
      dir,
      'fake-opencode',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      if (args[0] === 'models') {
        if (fs.existsSync(${JSON.stringify(failFlag)})) process.exit(1);
        console.log('anthropic/claude-sonnet-4-5');
        console.log('openai/gpt-5');
        process.exit(0);
      }
      const prompt = args[args.length - 1] || '';
      if (prompt.includes('__OC_ERR_EVENT__')) {
        console.log(JSON.stringify({ type: 'error', error: { data: { message: '500 boom' } } }));
        process.exit(1);
      }
      if (prompt.includes('__OC_ERR_STR__')) {
        console.log(JSON.stringify({ type: 'error', error: '401 invalid api key' }));
        process.exit(1);
      }
      if (prompt.includes('__OC_EMPTY__')) {
        process.exit(0);
      }
      const isSecond = args.includes('--session');
      if (!isSecond) {
        console.log(JSON.stringify({ type: 'reasoning', sessionID: 'oc-ses-1', part: { text: 'Thinking via OpenCode' } }));
        console.log(JSON.stringify({ type: 'tool_use', sessionId: 'oc-ses-1', part: { tool: 'bash', state: { input: { cmd: 'ls' }, status: 'completed' } } }));
        console.log(JSON.stringify({ type: 'tool_result', part: { tool: 'bash', isError: false } }));
        console.log(JSON.stringify({ type: 'text', part: { text: 'Edited [app.ts](workspace://app.ts)' } }));
        console.log('Plain fallback line');
        console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 200, output: 100, reasoning: 40, cache: { read: 10 } } } }));
      } else {
        console.log(JSON.stringify({ type: 'text', part: { text: 'Steered OpenCode turn.' } }));
      }
      `
    );

    vi.stubEnv('MILO_OPENCODE_BIN', fakeOpenCode);
    const discovered = await listOpenCodeModels();
    expect(discovered.map((m) => m.id)).toEqual(['opencode:anthropic/claude-sonnet-4-5', 'opencode:openai/gpt-5']);

    fs.writeFileSync(failFlag, '1');
    const fallbackModels = await listOpenCodeModels();
    expect(fallbackModels.length).toBeGreaterThan(0);

    const out: string[] = [];
    const thoughts: string[] = [];
    const fileRefs: string[] = [];
    let usageSeen = 0;
    let calls = 0;
    await runOpenCode(ws, {
      prompt: 'Fix tests',
      model: 'opencode:anthropic/claude-sonnet-4-5',
      providerKeys: { openrouter: 'sk-or-12345678', openai: 'sk-oa-12345678', deepseek: 'sk-ds-12345678' },
      thinkingBudget: 4096,
      signal: new AbortController().signal,
      callbacks: {
        onThoughtDelta: (t) => thoughts.push(t),
        onContentDelta: (c) => out.push(c),
        onToolCall: () => {},
        onToolResult: () => {},
        onFileRef: (f) => fileRefs.push(f),
        onUsage: (u) => { usageSeen = u.totalTokens; },
        consumePendingSteerings: () => {
          calls += 1;
          return calls === 2 ? ['Check lint too'] : [];
        },
        onSteeringApplied: () => {}
      }
    });

    expect(thoughts.join('')).toContain('Thinking via OpenCode');
    expect(out.join('')).toContain('Steered OpenCode turn.');
    expect(out.join('')).toContain('Plain fallback line');
    expect(fileRefs).toContain('app.ts');
    expect(usageSeen).toBe(340);

    const noopCb = () => ({
      onThoughtDelta: () => {},
      onContentDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onFileRef: () => {},
      consumePendingSteerings: () => [],
      onSteeringApplied: () => {}
    });

    await expect(runOpenCode(ws, { prompt: '__OC_ERR_EVENT__', model: 'opencode', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/exited with status 1/i);
    await expect(runOpenCode(ws, { prompt: '__OC_ERR_STR__', model: 'opencode', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/authentication failed/i);
    await expect(runOpenCode(ws, { prompt: '__OC_EMPTY__', model: 'opencode', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/returned no response/i);

    vi.stubEnv('MILO_OPENCODE_BIN', path.join(dir, 'missing-opencode'));
    expect(await listOpenCodeModels()).toEqual([]);
    await expect(runOpenCode(ws, { prompt: 'x', model: 'opencode', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/not installed/i);
  });

  it('runs Gemini CLI and Aider including token parsing, steering, and error paths', async () => {
    const dir = mkTempDir();
    const ws = new WorkspaceManager(path.join(dir, 'ws'));

    expect(parseAiderTokenLine('Tokens: 1.5k sent, 320 received. Cost: $0.01')).toMatchObject({ inputTokens: 1500, outputTokens: 320, totalTokens: 1820 });
    expect(parseAiderTokenLine('Tokens: 1.2m sent, 500k received.')).toMatchObject({ inputTokens: 1200000, outputTokens: 500000 });
    expect(parseAiderTokenLine('Tokens: 0 sent, 0 received.')).toBeNull();
    expect(parseAiderTokenLine('regular text')).toBeNull();

    const fakeGeminiCli = mkExecScript(
      dir,
      'fake-gemini-cli',
      `
      const args = process.argv.slice(2);
      const pIdx = args.indexOf('-p');
      const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
      if (prompt.includes('__G_ERR__')) {
        console.log(JSON.stringify({ type: 'error', message: '429 quota exceeded' }));
        process.exit(1);
      }
      if (prompt.includes('__G_EMPTY__')) {
        process.exit(0);
      }
      console.log(JSON.stringify({ type: 'thought', content: 'Planning...' }));
      console.log(JSON.stringify({ type: 'tool_use', tool_name: 'read_file', parameters: { path: 'a.ts' } }));
      console.log(JSON.stringify({ type: 'tool_result', tool_id: 'read_file', status: 'ok' }));
      console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'Updated [a.ts](workspace://a.ts).' }));
      console.log('Raw trailing line');
      console.log(JSON.stringify({ type: 'result', usage: { input_tokens: 90, output_tokens: 30 } }));
      `
    );

    const fakeAider = mkExecScript(
      dir,
      'fake-aider',
      `
      const args = process.argv.slice(2);
      const mIdx = args.indexOf('--message');
      const prompt = mIdx >= 0 ? args[mIdx + 1] : '';
      if (prompt.includes('__A_ERR__')) {
        console.error('401 invalid api key');
        process.exit(1);
      }
      if (prompt.includes('__A_EMPTY__')) {
        process.exit(0);
      }
      console.log('Applied edit to [b.ts](workspace://b.ts)');
      console.log('Tokens: 2.5k sent, 400 received. Cost: $0.02 message');
      `
    );

    vi.stubEnv('MILO_GEMINI_CLI_BIN', fakeGeminiCli);
    vi.stubEnv('MILO_AIDER_BIN', fakeAider);
    expect((await listGeminiCliModels()).length).toBeGreaterThan(0);
    expect((await listAiderModels()).length).toBeGreaterThan(0);

    let gCalls = 0;
    let gUsage = 0;
    const gRefs: string[] = [];
    await runGeminiCli(ws, {
      prompt: 'Check a.ts',
      model: 'gemini-cli:gemini-2.5-pro',
      apiKey: 'AIzaSyFakeKey1234',
      thinkingBudget: 2048,
      signal: new AbortController().signal,
      callbacks: {
        onThoughtDelta: () => {},
        onContentDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onFileRef: (f) => gRefs.push(f),
        onUsage: (u) => { gUsage = u.totalTokens; },
        consumePendingSteerings: () => (++gCalls === 2 ? ['Double check'] : []),
        onSteeringApplied: () => {}
      }
    });
    expect(gUsage).toBe(120);
    expect(gRefs).toContain('a.ts');

    let aCalls = 0;
    let aUsage = 0;
    const aRefs: string[] = [];
    await runAider(ws, {
      prompt: 'Edit b.ts',
      model: 'aider:claude-sonnet-4-5',
      thinkingBudget: 0,
      signal: new AbortController().signal,
      callbacks: {
        onThoughtDelta: () => {},
        onContentDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onFileRef: (f) => aRefs.push(f),
        onUsage: (u) => { aUsage = u.totalTokens; },
        consumePendingSteerings: () => (++aCalls === 2 ? ['Add comment'] : []),
        onSteeringApplied: () => {}
      }
    });
    expect(aUsage).toBe(2900);
    expect(aRefs).toContain('b.ts');

    const noopCb = () => ({
      onThoughtDelta: () => {},
      onContentDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onFileRef: () => {},
      consumePendingSteerings: () => [],
      onSteeringApplied: () => {}
    });

    await expect(runGeminiCli(ws, { prompt: '__G_ERR__', model: 'gemini-cli', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/quota/i);
    await expect(runGeminiCli(ws, { prompt: '__G_EMPTY__', model: 'gemini-cli', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/returned no response/i);

    await expect(runAider(ws, { prompt: '__A_ERR__', model: 'aider', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/authentication failed/i);
    await expect(runAider(ws, { prompt: '__A_EMPTY__', model: 'aider', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/returned no response/i);

    vi.stubEnv('MILO_GEMINI_CLI_BIN', path.join(dir, 'no-gemini'));
    vi.stubEnv('MILO_AIDER_BIN', path.join(dir, 'no-aider'));
    expect(await listGeminiCliModels()).toEqual([]);
    expect(await listAiderModels()).toEqual([]);
    await expect(runGeminiCli(ws, { prompt: 'x', model: 'gemini-cli', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/not installed/i);
    await expect(runAider(ws, { prompt: 'x', model: 'aider', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb() })).rejects.toThrow(/not installed/i);
  });
});

describe('Vault provider keys, multi-agent pricing, ModelCatalog, QueueManager, REST /api/providers & MCP', () => {
  it('encrypts, persists, decrypts, and zeroizes provider keys in RuntimeKeyVault', () => {
    const dir = mkTempDir();
    const fp = 'a'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyPrimaryKey1234', [{ label: 'pc', fingerprint: fp }]);
    const vaultPath = path.join(dir, 'vault.json');
    saveVaultFile(vaultPath, vault);

    const runtime = RuntimeKeyVault.fromFile(vaultPath);
    expect(() => runtime.getProviderKeys()).toThrow(/Vault is locked/);
    expect(() => runtime.setProviderKey(fp, clientUnlockKeys.pc, '!', 'secret-12345678')).toThrow(/Invalid provider/);
    expect(() => runtime.setProviderKey(fp, clientUnlockKeys.pc, 'anthropic', 'short')).toThrow(/non-empty/);

    runtime.setProviderKey(fp, clientUnlockKeys.pc, 'anthropic', 'sk-ant-secret-key-1234');
    runtime.setProviderKey(fp, clientUnlockKeys.pc, 'openai', 'sk-openai-secret-1234');
    expect(runtime.isUnlocked()).toBe(false);

    const reloaded = RuntimeKeyVault.fromFile(vaultPath);
    reloaded.unlock(fp, clientUnlockKeys.pc);
    expect(reloaded.getProviderKeys()).toEqual({
      anthropic: 'sk-ant-secret-key-1234',
      openai: 'sk-openai-secret-1234'
    });
    expect(reloaded.getStatus().providerKeyNames).toEqual(['anthropic', 'openai']);
    reloaded.lock();
    expect(reloaded.getStatus().providerKeyNames).toEqual([]);
  });

  it('prices Claude, DeepSeek, OpenCode, and Aider models accurately', () => {
    expect(resolveModelPricing('claude:claude-opus-4-6').tier).toBe('Claude Opus');
    expect(resolveModelPricing('claude:claude-sonnet-4-6').tier).toBe('Claude Sonnet');
    expect(resolveModelPricing('claude:claude-haiku-4-5').tier).toBe('Claude Haiku');
    expect(resolveModelPricing('opencode:deepseek/deepseek-reasoner').tier).toBe('DeepSeek Reasoner');
    expect(resolveModelPricing('opencode:deepseek/deepseek-chat').tier).toBe('DeepSeek Chat');
    expect(resolveModelPricing('aider:gpt-5-mini').tier).toBe('OpenAI / Codex Mini (Ref)');
  });

  it('discovers multi-provider models, serves /api/providers & MCP agent_list_providers, and runs Claude/OpenCode through QueueManager', async () => {
    const dir = mkTempDir();
    const ws = new WorkspaceManager(path.join(dir, 'ws'));
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    const fp = 'b'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyPrimaryKey1234', [{ label: 'pc', fingerprint: fp }]);
    const runtime = new RuntimeKeyVault(vault);

    const fakeClaude = mkExecScript(
      dir,
      'claude',
      `console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Hello from Claude', usage: { input_tokens: 50, output_tokens: 25 } }));`
    );
    const fakeOpenCode = mkExecScript(
      dir,
      'opencode',
      `
      if (process.argv[2] === 'models') {
        console.log('anthropic/claude-sonnet-4-5');
        process.exit(0);
      }
      console.log(JSON.stringify({ type: 'text', part: { text: 'Hello from OpenCode' } }));
      `
    );
    const fakeGeminiCli = mkExecScript(
      dir,
      'gemini',
      `console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello from Gemini CLI' }));`
    );
    const fakeAider = mkExecScript(dir, 'aider', `console.log('Hello from Aider');`);

    vi.stubEnv('MILO_CLAUDE_BIN', fakeClaude);
    vi.stubEnv('MILO_OPENCODE_BIN', fakeOpenCode);
    vi.stubEnv('MILO_GEMINI_CLI_BIN', fakeGeminiCli);
    vi.stubEnv('MILO_AIDER_BIN', fakeAider);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        models: [{ name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] }]
      })
    );

    const runner = new AgentRunner({ workspace: ws });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

    const catalog = new ModelCatalog();
    const discovered = await catalog.read(runtime, queue, fp, clientUnlockKeys.pc);
    expect(discovered.models.some((m) => m.provider === 'gemini')).toBe(true);
    expect(discovered.models.some((m) => m.provider === 'claude')).toBe(true);
    expect(discovered.models.some((m) => m.provider === 'opencode')).toBe(true);
    expect(discovered.models.some((m) => m.provider === 'gemini-cli')).toBe(true);
    expect(discovered.models.some((m) => m.provider === 'aider')).toBe(true);
    expect(discovered.providers).toHaveLength(6);
    fetchSpy.mockRestore();

    const server = new DaemonServer({
      db,
      vault: runtime,
      workspace: ws,
      queue,
      trustedProxySecret: 'test-proxy-sec'
    });
    const bound = await server.listen(0, '127.0.0.1');
    const headers = {
      'x-proxy-secret': 'test-proxy-sec',
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'pc',
      'x-client-unlock-key': clientUnlockKeys.pc,
      'content-type': 'application/json'
    };

    try {
      const provRes = await fetch(`http://127.0.0.1:${bound.port}/api/providers`, { headers });
      expect(provRes.status).toBe(200);
      const provBody = (await provRes.json()) as { providers: Array<{ id: string; available: boolean }> };
      expect(provBody.providers.find((p) => p.id === 'claude')?.available).toBe(true);
      expect(provBody.providers.find((p) => p.id === 'opencode')?.available).toBe(true);

      const mcpRes = await fetch(`http://127.0.0.1:${bound.port}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_list_providers', arguments: {} } })
      });
      expect(mcpRes.status).toBe(200);
      const mcpJson = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
      const parsedMcp = JSON.parse(mcpJson.result.content[0].text) as { providers: Array<{ id: string }> };
      expect(parsedMcp.providers).toHaveLength(6);

      // Enqueue and execute real tasks across Claude Code, OpenCode, Gemini CLI, and Aider!
      runtime.unlock(fp, clientUnlockKeys.pc);
      const s1 = db.createSession({ projectId: null, title: 'Claude Session' });
      const s2 = db.createSession({ projectId: null, title: 'OpenCode Session' });
      const s3 = db.createSession({ projectId: null, title: 'Gemini CLI Session' });
      const s4 = db.createSession({ projectId: null, title: 'Aider Session' });

      const t1 = queue.enqueue({ prompt: 'Say hi', clientCn: 'pc', sessionId: s1.id, model: 'claude:claude-sonnet-4-6' });
      const t2 = queue.enqueue({ prompt: 'Say hi', clientCn: 'pc', sessionId: s2.id, model: 'opencode:anthropic/claude-sonnet-4-5' });
      const t3 = queue.enqueue({ prompt: 'Say hi', clientCn: 'pc', sessionId: s3.id, model: 'gemini-cli:gemini-2.5-pro' });
      const t4 = queue.enqueue({ prompt: 'Say hi', clientCn: 'pc', sessionId: s4.id, model: 'aider:claude-sonnet-4-5' });

      await queue.waitForIdle();
      expect(db.getTask(t1.id)?.status).toBe('completed');
      expect(db.getTask(t2.id)?.status).toBe('completed');
      expect(db.getTask(t3.id)?.status).toBe('completed');
      expect(db.getTask(t4.id)?.status).toBe('completed');
      expect(db.listTokenUsage({ limit: 20 }).some((u) => u.provider === 'claude')).toBe(true);

      // Exercise AgentRunner direct guard branches (missing codexAuth, missing apiKey, gemini: prefix)
      const noopCb = {
        onThoughtDelta: () => {},
        onContentDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onFileRef: () => {},
        consumePendingSteerings: () => [],
        onSteeringApplied: () => {}
      };
      await expect(
        runner.runTask({ prompt: 'hi', model: 'codex:gpt-6.3-astra', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb })
      ).rejects.toThrow(/Codex is not connected/);
      await expect(
        runner.runTask({ prompt: 'hi', model: 'gemini:gemini-4-neon', thinkingBudget: 0, signal: new AbortController().signal, callbacks: noopCb })
      ).rejects.toThrow(/Gemini is not connected/);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('discovers Claude/OpenCode models via ModelCatalog and resolves default model cleanly without GEMINI_API_KEY', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-nogemini-'));
    const fakeClaude = path.join(tmp, 'claude');
    fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    const origClaude = process.env.MILO_CLAUDE_BIN;
    process.env.MILO_CLAUDE_BIN = fakeClaude;
    try {
      const fp = 'b'.repeat(64);
      const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault(
        '',
        [{ label: 'pc-mcp', fingerprint: fp }],
        { anthropic: 'sk-ant-test-key-9999' }
      );
      const vault = new RuntimeKeyVault(vaultFile);
      expect(vault.getStatus().geminiConfigured).toBe(false);

      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'ws'));
      const runner = new AgentRunner({ workspace });
      const queue = new QueueManager({ db, vault, runner });
      try {
        const catalog = new ModelCatalog();
        const res = await catalog.read(vault, queue, fp, clientUnlockKeys['pc-mcp'], true);
        expect(res.providers.find((p) => p.id === 'gemini')?.available).toBe(false);
        expect(res.providers.find((p) => p.id === 'claude')?.available).toBe(true);
        expect(res.models.some((m) => m.id.startsWith('claude:'))).toBe(true);
        expect(res.models.some((m) => m.provider === 'gemini')).toBe(false);
        expect(resolveDefaultModel(res.providers)).toBe('claude:claude-sonnet-4-6');
        expect(resolveDefaultModel(res.providers, 'opencode:openai/gpt-5')).toBe('opencode:openai/gpt-5');
      } finally {
        db.close();
      }
    } finally {
      if (origClaude === undefined) delete process.env.MILO_CLAUDE_BIN;
      else process.env.MILO_CLAUDE_BIN = origClaude;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
