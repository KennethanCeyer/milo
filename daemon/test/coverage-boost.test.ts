import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { ModelCatalog } from '../src/agent/catalog.js';
import { listCodexModels, runCodex } from '../src/agent/codex.js';
import { BackgroundJobManager, isProcessAlive, killProcessGroup } from '../src/agent/jobs.js';
import { codexOptions, geminiOption, geminiOptions, geminiThinking, isCodex, listGeminiModels } from '../src/agent/models.js';
import {
  AgentRunner,
  executeWorkspaceTool,
  formatReadableError,
  isTransientProviderError,
  runShellCommand
} from '../src/agent/runner.js';
import {
  decryptPairingPayload,
  encryptPairingPayload,
  findDefaultProfilePath,
  startQrPairingServer
} from '../src/cli/pair-qr.js';
import { generateCA, generateServerCert } from '../src/crypto/pki.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { loadAttachments, saveAttachments, saveGeneratedImage } from '../src/files/attachments.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { CompletionPush } from '../src/push.js';
import { QueueManager } from '../src/queue/manager.js';
import { resolveUpliftServerBinary, UpliftEdgeProcess } from '../src/uplift-edge.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('UpliftEdgeProcess and resolveUpliftServerBinary', () => {
  it('resolves existing binary files and ignores directories or missing paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-edge-resolve-'));
    try {
      const bin = path.join(dir, 'milo-server');
      fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o700 });
      expect(resolveUpliftServerBinary(bin)).toBe(bin);

      // Passing a directory as customPath should skip it
      const resolved = resolveUpliftServerBinary(dir);
      expect(resolved).not.toBe(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts, parses ready JSON, rejects double start, handles non-JSON lines and stops cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-edge-proc-'));
    try {
      const fakeBin = path.join(dir, 'fake-uplift');
      fs.writeFileSync(
        fakeBin,
        `#!/usr/bin/env node
console.log('booting...');
console.log('{invalid json');
console.log(JSON.stringify({ port: 43210 }));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`,
        { mode: 0o700 }
      );
      const proc = new UpliftEdgeProcess();
      // stop when not started is a no-op
      await proc.stop();

      const info = await proc.start({
        binPath: fakeBin,
        host: '127.0.0.1',
        port: 0,
        workers: 1,
        upstreamHost: '127.0.0.1',
        upstreamPort: 9000,
        trustedProxySecret: 'secret',
        staticDir: dir,
        fallbackStaticDir: dir,
        rateLimitPerMinute: 120
      });
      expect(info.host).toBe('127.0.0.1');
      expect(info.port).toBe(43210);
      expect(proc.getPort()).toBe(43210);

      await expect(
        proc.start({
          binPath: fakeBin,
          host: '127.0.0.1',
          port: 0,
          upstreamHost: '127.0.0.1',
          upstreamPort: 9000,
          trustedProxySecret: 'secret'
        })
      ).rejects.toThrow(/already running/);

      await proc.stop();
      // Calling stop again after already stopped is safe
      await proc.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects when child exits prematurely or fails to spawn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-edge-fail-'));
    try {
      const crashBin = path.join(dir, 'crash-uplift');
      fs.writeFileSync(
        crashBin,
        `#!/usr/bin/env node
console.error('fatal bind error');
process.exit(2);
`,
        { mode: 0o700 }
      );
      const proc = new UpliftEdgeProcess();
      await expect(
        proc.start({
          binPath: crashBin,
          host: '127.0.0.1',
          port: 0,
          upstreamHost: '127.0.0.1',
          upstreamPort: 9000,
          trustedProxySecret: 'secret'
        })
      ).rejects.toThrow(/exited before ready.*fatal bind error/);

      await expect(
        proc.start({
          binPath: path.join(dir, 'missing-bin'),
          host: '127.0.0.1',
          port: 0,
          upstreamHost: '127.0.0.1',
          upstreamPort: 9000,
          trustedProxySecret: 'secret'
        })
      ).rejects.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('attachments validation, mime sniffing, loading and generated images', () => {
  it('identifies PNG, JPEG, WEBP, PDF, text and binary files and enforces safety checks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-attach-'));
    try {
      fs.mkdirSync(path.join(dir, 'proj'), { recursive: true });
      const ws = new WorkspaceManager(dir);

      expect(() => saveAttachments(ws, 'proj', [])).toThrow(/Select 1–6/);
      expect(() => saveAttachments(ws, 'proj', 'not-array')).toThrow(/Select 1–6/);
      expect(() => saveAttachments(ws, 'proj', [{ name: '../evil.txt', data: 'aGk=' }])).toThrow(/Invalid attachment name/);
      expect(() => saveAttachments(ws, 'proj', [{ name: '', data: 'aGk=' }])).toThrow(/Invalid attachment name/);
      expect(() => saveAttachments(ws, 'proj', [{ name: 'a.txt', data: '!!!not-base64!!!' }])).toThrow(/Invalid or empty/);
      expect(() => saveAttachments(ws, 'proj', [{ name: 'a.txt', data: '' }])).toThrow(/Invalid or empty/);

      const png = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
      const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
      const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 ')]);
      const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n');
      const txt = Buffer.from('hello world');
      const bin = Buffer.from([0x00, 0x01, 0x02, 0xff]);

      const saved = saveAttachments(ws, 'proj', [
        { name: 'a.png', data: png.toString('base64') },
        { name: 'b.jpg', data: jpeg.toString('base64') },
        { name: 'c.webp', data: webp.toString('base64') },
        { name: 'd.pdf', data: pdf.toString('base64') },
        { name: 'e.txt', data: txt.toString('base64') },
        { name: 'f.bin', data: bin.toString('base64') }
      ]);
      expect(saved.attachments.map((a) => a.mime)).toEqual([
        'image/png',
        'image/jpeg',
        'image/webp',
        'application/pdf',
        'text/plain',
        'application/octet-stream'
      ]);

      const loaded = loadAttachments(ws, 'proj', saved.attachments);
      expect(loaded).toHaveLength(6);

      // Tamper content same size -> digest mismatch
      fs.writeFileSync(loaded[4].abs, Buffer.from('HELLO WORLD'));
      expect(() => loadAttachments(ws, 'proj', [saved.attachments[4]])).toThrow(/Attachment changed/);

      // Tamper size -> unavailable
      fs.writeFileSync(loaded[4].abs, Buffer.from('short'));
      expect(() => loadAttachments(ws, 'proj', [saved.attachments[4]])).toThrow(/Attachment unavailable/);

      // Generated images
      const md = saveGeneratedImage(ws, 'proj', png.toString('base64'));
      expect(md).toContain('![preview.png](workspace://');
      expect(() => saveGeneratedImage(ws, 'proj', txt.toString('base64'))).toThrow(/Unsupported image/);

      saved.discard();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('models and ModelCatalog', () => {
  it('covers all Gemini/Codex model variants, thinking configs, and pagination', async () => {
    expect(isCodex('codex')).toBe(true);
    expect(isCodex('codex:gpt-5')).toBe(true);
    expect(isCodex('gemini-4-neon')).toBe(false);

    expect(geminiOption('gemini-4-neon').efforts).toContain('xhigh');
    expect(geminiOption('gemini-4-carbon').defaultEffort).toBe('medium');
    expect(geminiOption('gemini-3.6-flash').efforts).toContain('minimal');
    expect(geminiOption('gemini-3-flash-preview').defaultEffort).toBe('high');
    expect(geminiOption('gemini-3.1-flash-lite-preview').defaultEffort).toBe('minimal');
    expect(geminiOption('gemini-3.1-pro-preview').defaultEffort).toBe('high');
    expect(geminiOption('gemini-2.5-pro').efforts).toContain('max');
    expect(geminiOption('gemini-2.5-flash-lite').efforts).toContain('off');
    expect(geminiOption('gemini-unknown-future').efforts).toEqual(['auto']);

    const opts = geminiOptions([
      { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-neon', displayName: 'Gemini 4 Neon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-custom', supportedGenerationMethods: ['generateContent'], thinking: false },
      {
        name: 'models/gemini-3.6-flash',
        supportedGenerationMethods: ['generateContent'],
        supportedThinkingLevels: ['LOW', 'HIGH'],
        defaultThinkingLevel: 'HIGH'
      },
      { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/other-model', supportedGenerationMethods: ['generateContent'] }
    ]);
    expect(opts[0].id).toBe('gemini-4-neon');
    expect(opts.find((o) => o.id === 'gemini-custom')?.efforts).toEqual(['auto']);
    expect(opts.find((o) => o.id === 'gemini-3.6-flash')?.defaultEffort).toBe('high');

    expect(geminiThinking('gemini-4-neon', 4096, 'auto')).toBeUndefined();
    expect(geminiThinking('gemini-2.5-pro', 4096, 'off')).toEqual({ includeThoughts: false, thinkingBudget: 0 });
    expect(geminiThinking('gemini-2.5-pro', 4096)).toEqual({ includeThoughts: true, thinkingBudget: 4096 });
    expect(geminiThinking('gemini-4-neon', 24576)).toEqual({ includeThoughts: true, thinkingLevel: 'XHIGH' });
    expect(geminiThinking('gemini-4-neon', 10240)).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
    expect(geminiThinking('gemini-4-neon', 4096)).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' });
    expect(geminiThinking('gemini-4-neon', 512)).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' });
    expect(geminiThinking('gemini-unknown-future', 512)).toBeUndefined();

    expect(
      codexOptions([
        { model: 'gpt-5-codex', displayName: 'GPT-5-Codex', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
        { model: 'hidden-model', hidden: true }
      ])
    ).toEqual([
      { id: 'codex:gpt-5-codex', label: 'GPT-5 Codex', provider: 'codex', efforts: ['high'], defaultEffort: 'high', isDefault: true }
    ]);

    let page = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        page += 1;
        if (page === 1) {
          return {
            ok: true,
            json: async () => ({
              models: [{ name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] }],
              nextPageToken: 'p2'
            })
          };
        }
        return {
          ok: true,
          json: async () => ({
            models: [{ name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }]
          })
        };
      })
    );
    const listed = await listGeminiModels('fake-key');
    expect(listed.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-2.5-pro']);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));
    await expect(listGeminiModels('fake-key')).rejects.toThrow(/unavailable/);
  });

  it('handles ModelCatalog locking, cache, queue busy, stale fallback, and validation', async () => {
    const fp = 'd'.repeat(64);
    const { vault, clientUnlockKeys } = createEncryptedVault('gemini-key', [{ label: 'pc', fingerprint: fp }]);
    const runtime = new RuntimeKeyVault(vault);
    const catalog = new ModelCatalog();

    const busyQueue = { isProcessing: () => true } as unknown as QueueManager;
    const idleQueue = { isProcessing: () => false } as unknown as QueueManager;

    const origPath = process.env.PATH;
    process.env.PATH = '';
    try {
      expect(await catalog.read(runtime, busyQueue, fp)).toMatchObject({
        models: [expect.objectContaining({ id: 'gemini-4-neon', provider: 'gemini' })],
        stale: ['gemini']
      });
      expect(() => catalog.read(runtime, idleQueue, fp)).toThrow(/Unlock key required/);

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          json: async () => ({
            models: [{ name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] }]
          })
        }))
      );
      const first = await catalog.read(runtime, idleQueue, fp, clientUnlockKeys.pc);
      expect(first.models.map((m) => m.id)).toEqual(['gemini-4-neon']);
      expect(runtime.isUnlocked()).toBe(false);

      // Cache hit without unlocking
      const cached = await catalog.read(runtime, idleQueue, fp);
      expect(cached).toBe(first);

      // Busy queue returns cached last
      expect(await catalog.read(runtime, busyQueue, fp)).toBe(first);
    } finally {
      process.env.PATH = origPath;
    }

    // Validation
    catalog.validate('codex', 'anything');
    catalog.validate('gemini-4-neon', 'high');
    expect(() => catalog.validate('gemini-4-neon', 'bogus')).toThrow(/Unsupported effort/);
    expect(() => catalog.validate('gemini-4-neon', 123)).toThrow(/Unsupported effort/);

    // Empty catalog response marks gemini stale
    const freshCatalog = new ModelCatalog();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ models: [] }) })));
    const staleRes = await freshCatalog.read(runtime, idleQueue, fp, clientUnlockKeys.pc);
    expect(staleRes.stale).toContain('gemini');
  });
});

describe('BackgroundJobManager and process helpers', () => {
  it('checks process liveness, kills safely, starts/inspects/lists/stops jobs and handles invalid inputs', async () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-5)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(999_999_999)).toBe(false);

    killProcessGroup(0, 'SIGTERM');
    killProcessGroup(999_999_999, 'SIGTERM');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-jobs-'));
    try {
      const mgr = new BackgroundJobManager(path.join(dir, 'jobs'));
      expect(() => mgr.startJob({ command: '   ', cwd: dir, env: process.env as Record<string, string> })).toThrow(/empty/);
      expect(() => mgr.inspectJob('bad-id')).toThrow(/Invalid background job id/);
      expect(mgr.inspectJob('job_0123456789')).toBeNull();
      expect(await mgr.stopJob('job_0123456789')).toBeNull();

      // Corrupt meta.json -> readMeta returns null
      const badDir = path.join(mgr.jobsDir, 'job_aaaaaaaaaa');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'meta.json'), '{bad');
      expect(mgr.inspectJob('job_aaaaaaaaaa')).toBeNull();

      // Non-job file in jobsDir is skipped by listJobs
      fs.writeFileSync(path.join(mgr.jobsDir, 'notes.txt'), 'ignore');

      // Fake dead job with status=running to hit status transition & missing log
      const deadDir = path.join(mgr.jobsDir, 'job_bbbbbbbbbb');
      fs.mkdirSync(deadDir, { recursive: true });
      fs.writeFileSync(
        path.join(deadDir, 'meta.json'),
        JSON.stringify({
          id: 'job_bbbbbbbbbb',
          label: 'dead',
          command: 'true',
          cwd: dir,
          pid: 999_999_999,
          status: 'running',
          startedAt: new Date().toISOString(),
          endedAt: null,
          exitCode: null,
          signal: null,
          logPath: path.join(deadDir, 'output.log')
        })
      );
      const deadInfo = mgr.inspectJob('job_bbbbbbbbbb');
      expect(deadInfo?.status).toBe('exited');
      expect(deadInfo?.logBytes).toBe(0);

      // Start a quick exiting job with output
      const quick = mgr.startJob({
        command: 'echo hello-job && echo line2',
        cwd: dir,
        env: process.env as Record<string, string>,
        label: 'quick'
      });
      await new Promise((r) => setTimeout(r, 250));
      const quickInfo = mgr.inspectJob(quick.id, 10);
      expect(quickInfo?.tail).toContain('hello-job');

      // Start a long-running job and stop it
      const sleeper = mgr.startJob({
        command: 'sleep 30',
        cwd: dir,
        env: process.env as Record<string, string>
      });
      const listed = mgr.listJobs();
      expect(listed.length).toBeGreaterThanOrEqual(2);
      const stopped = await mgr.stopJob(sleeper.id);
      expect(stopped?.status).toBe('stopped');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CompletionPush extra branches and QR pairing extra branches', () => {
  it('loads subject from server.crt, rejects bad VAPID and logs non-404/410 push errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-push-ext-'));
    const fp = 'e'.repeat(64);
    const { vault } = createEncryptedVault('gemini-key', [{ label: 'phone', fingerprint: fp }]);
    const runtime = new RuntimeKeyVault(vault);
    const db = new DaemonDatabase(':memory:');
    try {
      const certsDir = path.join(dir, 'certs');
      const ca = generateCA(certsDir);
      generateServerCert(certsDir, ca.certPath, ca.keyPath, ['127.0.0.1']);

      const send = vi.fn(async () => {
        throw Object.assign(new Error('500 internal'), { statusCode: 500 });
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const push = new CompletionPush(db, runtime, dir, undefined, send);

      // Validation errors
      expect(() => push.subscribe(fp, { endpoint: 'not-a-url', keys: {} })).toThrow();
      expect(() => push.subscribe(fp, { endpoint: 'http://web.push.apple.com/a', keys: {} })).toThrow();
      expect(() =>
        push.subscribe(fp, { endpoint: 'https://web.push.apple.com:8443/a', keys: { p256dh: 'x', auth: 'y' } })
      ).toThrow();
      expect(() =>
        push.subscribe(fp, {
          endpoint: 'https://web.push.apple.com/a',
          keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(22) }
        })
      ).toThrow();

      const keys = { p256dh: webpush.generateVAPIDKeys().publicKey, auth: crypto.randomBytes(16).toString('base64url') };
      push.subscribe(fp, { endpoint: 'https://web.push.apple.com/valid', keys });
      const task = db.createTask({ prompt: 'hi', model: 'codex', clientCn: 'phone', thinkingBudget: 4096, notifyFingerprint: fp });
      push.notify(task.id, 'completed');
      await push.drain();
      expect(warn).toHaveBeenCalled();
      // 500 should NOT unsubscribe
      expect(push.info(fp).subscribed).toBe(true);

      // Corrupt push-vapid.json throws
      fs.writeFileSync(path.join(dir, 'push-vapid.json'), '{}');
      expect(() => new CompletionPush(db, runtime, dir, 'https://example.com', send)).toThrow(/Invalid VAPID/);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates pairing key/payload sizes, default profile lookup, and TTL expiry', async () => {
    expect(() => encryptPairingPayload(Buffer.from('hi'), Buffer.alloc(16))).toThrow(/32 bytes/);
    expect(() => decryptPairingPayload(Buffer.alloc(10), Buffer.alloc(32))).toThrow(/too short/);

    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-pair-home-'));
    try {
      expect(findDefaultProfilePath(fakeHome)).toBeNull();
      const clientsDir = path.join(fakeHome, '.agy-remote', 'clients');
      fs.mkdirSync(clientsDir, { recursive: true });
      const legacy = path.join(clientsDir, 'antigravity-iphone.mobileconfig');
      fs.writeFileSync(legacy, 'legacy');
      expect(findDefaultProfilePath(fakeHome)).toBe(legacy);
      const modern = path.join(clientsDir, 'milo-iphone.mobileconfig');
      fs.writeFileSync(modern, 'modern');
      expect(findDefaultProfilePath(fakeHome)).toBe(modern);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }

    await expect(startQrPairingServer({ profileData: Buffer.from('<plist></plist>') })).rejects.toThrow(/Invalid Milo/);

    const validProfile = Buffer.from('<plist>com.apple.security.pkcs12 com.apple.security.root</plist>');
    const srv = await startQrPairingServer({ profileData: validProfile, host: '127.0.0.1', ttlMs: 40 });
    await new Promise((r) => setTimeout(r, 80));
    await srv.close();
  });
});

describe('Codex edge cases: commentary, image generation, steering, errors', () => {
  it.skipIf(process.platform === 'win32')('handles commentary, imageGeneration, non-streamed text, interactive request, and steering', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-codex-ext-'));
    const cli = path.join(root, 'mock-codex-ext');
    const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d', 'hex').toString('base64');
    try {
      fs.writeFileSync(
        cli,
        `#!/usr/bin/env node
const emit = d => console.log(JSON.stringify(d));
const ev = (method, params) => emit({ method, params: { threadId: 't1', ...params } });
let turnCount = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line);
  if (method === 'initialized') return;
  if (method === 'thread/start') return emit({ id, result: { thread: { id: 't1' } } });
  emit({ id, result: {} });
  if (method === 'turn/start') {
    turnCount += 1;
    // Emit an interactive request that Milo must reject with -32601
    if (turnCount === 1) emit({ id: 999, method: 'approval/request', params: {} });
    ev('turn/started', { turn: { id: 'turn-' + turnCount } });
    if (turnCount === 1) {
      ev('item/started', { item: { type: 'agentMessage', id: 'c1', phase: 'commentary' } });
      ev('item/agentMessage/delta', { itemId: 'c1', delta: 'thinking...' });
      ev('item/completed', { item: { type: 'agentMessage', id: 'c1', phase: 'commentary' } });
      ev('item/completed', { item: { type: 'imageGeneration', id: 'img1', result: '${pngBase64}' } });
      ev('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Done!' } });
      ev('turn/completed', { turn: { status: 'completed' } });
    } else {
      ev('item/agentMessage/delta', { itemId: 'm2', delta: 'Steered reply' });
      ev('turn/completed', { turn: { status: 'completed' } });
    }
  }
});
`,
        { mode: 0o700 }
      );
      vi.stubEnv('AGY_CODEX_BIN', cli);
      const workspace = new WorkspaceManager(root);
      const thoughts: string[] = [];
      const content: string[] = [];
      const steerApplied: string[][] = [];
      let steerChecks = 0;
      await runCodex(
        workspace,
        {
          accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.sig',
          chatgptAccountId: 'acct'
        },
        {
          taskId: 't-1',
          prompt: 'initial',
          model: 'codex',
          thinkingBudget: 4096,
          liveSearch: true,
          priorTurns: [{ prompt: 'prev', response: 'ans' }],
          signal: new AbortController().signal,
          callbacks: {
            onThoughtDelta: (t) => thoughts.push(t),
            onContentDelta: (c) => content.push(c),
            onToolCall: () => {},
            onToolResult: () => {},
            onFileRef: () => {},
            consumePendingSteerings: () => {
              steerChecks += 1;
              return steerChecks === 2 ? ['follow-up'] : [];
            },
            onSteeringApplied: (items) => steerApplied.push(items)
          }
        }
      );
      expect(thoughts.join('')).toContain('thinking...');
      expect(content.join('')).toContain('![preview.png]');
      expect(content.join('')).toContain('Done!');
      expect(content.join('')).toContain('Steered reply');
      expect(steerApplied).toEqual([['follow-up']]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('maps 401, 429, generic, and missing-binary Codex errors safely', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-codex-err-'));
    try {
      const mkCli = (name: string, errPayload: string) => {
        const p = path.join(root, name);
        fs.writeFileSync(
          p,
          `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, id } = JSON.parse(line);
  if (method === 'initialize') console.log(JSON.stringify({ id, error: ${errPayload} }));
});
`,
          { mode: 0o700 }
        );
        return p;
      };
      const auth = {
        accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.sig',
        chatgptAccountId: 'acct'
      };
      vi.stubEnv('AGY_CODEX_BIN', mkCli('c401', JSON.stringify({ code: 401, message: 'unauthorized' })));
      await expect(listCodexModels(auth)).rejects.toThrow(/login expired/);

      vi.stubEnv('AGY_CODEX_BIN', mkCli('c429', JSON.stringify({ code: 429, message: 'rate limit' })));
      await expect(listCodexModels(auth)).rejects.toThrow(/usage limit/);

      vi.stubEnv('AGY_CODEX_BIN', mkCli('c500', JSON.stringify({ code: 500, message: 'boom' })));
      await expect(listCodexModels(auth)).rejects.toThrow(/temporarily unavailable/);

      vi.stubEnv('AGY_CODEX_BIN', mkCli('c400', JSON.stringify({ code: 400, message: 'bad payload' })));
      await expect(listCodexModels(auth)).rejects.toThrow(/could not complete/);

      vi.stubEnv('AGY_CODEX_BIN', path.join(root, 'does-not-exist-codex'));
      await expect(listCodexModels(auth)).rejects.toThrow(/Install Codex CLI/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('AgentRunner shell, transient errors, and workspace tool edge cases', () => {
  it('classifies transient errors across nested Error causes, object causes, and non-Error values', () => {
    expect(isTransientProviderError(Object.assign(new Error('outer'), { code: 'ECONNRESET', status: 503 }))).toBe(true);
    expect(
      isTransientProviderError(
        Object.assign(new Error('wrapper'), { cause: Object.assign(new Error('inner'), { code: 'ETIMEDOUT' }) })
      )
    ).toBe(true);
    expect(
      isTransientProviderError(Object.assign(new Error('wrapper'), { cause: { code: 'UND_ERR_SOCKET', message: 'closed' } }))
    ).toBe(true);
    expect(isTransientProviderError('HTTP 429 rate limit')).toBe(true);
    expect(isTransientProviderError('validation error')).toBe(false);
    expect(formatReadableError(new Error('plain failure'))).toContain('plain failure');
    expect(formatReadableError('string failure')).toContain('string failure');
  });

  it('handles runShellCommand timeout, abort, pre-abort, large stdout truncation, non-zero exit, and spawn error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-shell-'));
    try {
      // Timeout path
      const timedOut = await runShellCommand({
        command: 'sleep 5',
        cwd: dir,
        env: process.env as Record<string, string>,
        timeoutMs: 80
      });
      expect(timedOut.ok).toBe(false);
      expect(timedOut.timedOut).toBe(true);

      // Abort mid-run
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 60);
      const aborted = await runShellCommand({
        command: 'sleep 5',
        cwd: dir,
        env: process.env as Record<string, string>,
        timeoutMs: 5000,
        signal: ac.signal
      });
      expect(aborted.ok).toBe(false);
      expect(aborted.error).toContain('cancelled');

      // Pre-aborted signal
      const preAc = new AbortController();
      preAc.abort();
      const preAborted = await runShellCommand({
        command: 'sleep 5',
        cwd: dir,
        env: process.env as Record<string, string>,
        timeoutMs: 5000,
        signal: preAc.signal
      });
      expect(preAborted.ok).toBe(false);

      // Large stdout truncation (> 24_000 bytes)
      const large = await runShellCommand({
        command: 'node -e "process.stdout.write(\'x\'.repeat(30000))"',
        cwd: dir,
        env: process.env as Record<string, string>,
        timeoutMs: 5000
      });
      expect(large.ok).toBe(true);
      expect(large.stdout.length).toBe(16_000);

      // Non-zero exit + stderr
      const bad = await runShellCommand({
        command: 'echo err >&2; exit 3',
        cwd: dir,
        env: process.env as Record<string, string>,
        timeoutMs: 5000
      });
      expect(bad.ok).toBe(false);
      expect(bad.exitCode).toBe(3);

      // Spawn error via missing cwd
      const spawnErr = await runShellCommand({
        command: 'echo hi',
        cwd: path.join(dir, 'nonexistent-dir'),
        env: process.env as Record<string, string>,
        timeoutMs: 5000
      });
      expect(spawnErr.ok).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exercises executeWorkspaceTool edge cases (wait_seconds, background jobs, git errors, unknown tool)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-tools-'));
    try {
      const ws = new WorkspaceManager(dir);
      const jobs = new BackgroundJobManager(path.join(dir, 'jobs'));

      expect(await executeWorkspaceTool(ws, 'run_command', { command: '' })).toMatchObject({ ok: false });
      expect(await executeWorkspaceTool(ws, 'start_background_job', { command: '' }, undefined, { jobs })).toMatchObject({
        ok: false
      });
      expect(await executeWorkspaceTool(ws, 'check_background_job', { jobId: '' }, undefined, { jobs })).toMatchObject({
        ok: false
      });
      expect(
        await executeWorkspaceTool(ws, 'check_background_job', { jobId: 'job_0123456789' }, undefined, { jobs })
      ).toMatchObject({ ok: false });
      expect(await executeWorkspaceTool(ws, 'stop_background_job', { jobId: '' }, undefined, { jobs })).toMatchObject({
        ok: false
      });
      expect(
        await executeWorkspaceTool(ws, 'stop_background_job', { jobId: 'job_0123456789' }, undefined, { jobs })
      ).toMatchObject({ ok: false });

      // Default jobs manager via AGY_DATA_DIR and fallback tmpdir
      vi.stubEnv('AGY_DATA_DIR', dir);
      expect(await executeWorkspaceTool(ws, 'list_background_jobs', {})).toMatchObject({ ok: true });
      vi.stubEnv('AGY_DATA_DIR', '');
      expect(await executeWorkspaceTool(ws, 'list_background_jobs', {})).toMatchObject({ ok: true });

      // start/check/stop background job success paths + run_command with cwd and timeoutSeconds
      const subDir = path.join(dir, 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      const cmdRes = await executeWorkspaceTool(ws, 'run_command', { command: 'echo ok', cwd: 'sub', timeoutSeconds: 10 });
      expect(cmdRes).toMatchObject({ ok: true });

      const started = await executeWorkspaceTool(
        ws,
        'start_background_job',
        { command: 'sleep 20', cwd: 'sub', label: 'bg-sleep' },
        undefined,
        { jobs }
      );
      expect(started.ok).toBe(true);
      const jobId = (started.job as { id: string }).id;
      const checked = await executeWorkspaceTool(ws, 'check_background_job', { jobId, tailLines: 10 }, undefined, { jobs });
      expect(checked.ok).toBe(true);
      const stopped = await executeWorkspaceTool(ws, 'stop_background_job', { jobId }, undefined, { jobs });
      expect(stopped.ok).toBe(true);

      // Attachment size > 10MB guard
      const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41).toString('base64');
      expect(() => saveAttachments(ws, 'sub', [{ name: 'big.txt', data: big }])).toThrow(/10 MB/);

      // wait_seconds: elapsed, woken by steering, and aborted
      const elapsed = await executeWorkspaceTool(ws, 'wait_seconds', { seconds: 0.05, reason: 'short' });
      expect(elapsed).toMatchObject({ ok: true, outcome: 'elapsed' });

      const woken = await executeWorkspaceTool(ws, 'wait_seconds', { seconds: 2 }, undefined, {
        hasPendingSteerings: () => true
      });
      expect(woken).toMatchObject({ ok: true, outcome: 'woken' });

      const ac = new AbortController();
      ac.abort();
      const abortedWait = await executeWorkspaceTool(ws, 'wait_seconds', { seconds: 2 }, undefined, { signal: ac.signal });
      expect(abortedWait).toMatchObject({ ok: false, outcome: 'aborted' });

      // git_pull / git_create_pr validation + failure paths
      expect(await executeWorkspaceTool(ws, 'git_pull', { repoPath: '' })).toMatchObject({ ok: false });
      expect(await executeWorkspaceTool(ws, 'git_create_pr', { repoPath: '', branch: '', title: '' })).toMatchObject({
        ok: false
      });
      expect(await executeWorkspaceTool(ws, 'git_pull', { repoPath: '.' })).toMatchObject({ ok: false });
      expect(
        await executeWorkspaceTool(ws, 'git_create_pr', { repoPath: '.', branch: 'feat/x', title: 'Test PR', base: 'main' })
      ).toMatchObject({ ok: false });

      expect(await executeWorkspaceTool(ws, 'unknown_tool_xyz', {})).toMatchObject({ ok: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
