import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ModelCatalog } from '../src/agent/catalog.js';
import { codexOptions, geminiOptions, geminiThinking } from '../src/agent/models.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import type { QueueManager } from '../src/queue/manager.js';

it('uses capability metadata and leaves unrecognized Gemini models on provider defaults', () => {
  const common = { supportedGenerationMethods: ['generateContent'] };
  const options = geminiOptions([
    { ...common, name: 'models/gemini-4-neon' },
    { ...common, name: 'models/gemini-4-carbon' },
    { ...common, name: 'models/gemini-next' },
    { ...common, name: 'models/gemini-future', supportedThinkingLevels: ['LOW', 'HIGH'], defaultThinkingLevel: 'HIGH' },
    { ...common, name: 'models/gemini-image-preview' },
    { name: 'models/gemini-embedding' }
  ]);
  expect(options).toHaveLength(4);
  expect(options[0]).toMatchObject({ defaultEffort: 'high', efforts: ['low','medium','high','xhigh'] });
  expect(options.find(o => o.id === 'gemini-4-carbon')?.efforts).toEqual(['low','medium','high']);
  expect(options.find(o => o.id === 'gemini-next')?.efforts).toEqual(['auto']);
  expect(options.find(o => o.id === 'gemini-future')).toMatchObject({ efforts: ['low','high'], defaultEffort: 'high' });
  expect(geminiThinking('gemini-next', 4096, 'auto')).toBeUndefined();
  expect(geminiThinking('gemini-4-neon', 4096, 'xhigh')).toEqual({ includeThoughts: true, thinkingLevel: 'XHIGH' });
  expect(geminiThinking('gemini-2.5-flash', 4096, 'off')).toEqual({ includeThoughts: false, thinkingBudget: 0 });
  expect(codexOptions([{ model: 'hidden', hidden: true }, { model: 'future' }])).toMatchObject([{ id: 'codex:future', efforts: ['auto'] }]);
});

it('coalesces discovery, relocks before network I/O finishes, and rejects unsupported effort', async () => {
  const fp = '1'.repeat(64);
  const { vault, clientUnlockKeys } = createEncryptedVault('test-key', [{ label: 'pc', fingerprint: fp }]);
  const runtime = new RuntimeKeyVault(vault);
  const queue = { isProcessing: () => false } as QueueManager;
  const catalog = new ModelCatalog();
  const origPath = process.env.PATH;
  process.env.PATH = '';
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({models: [
    { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] }
  ]}));
  try {
    const read = () => catalog.read(runtime, queue, fp, clientUnlockKeys.pc);
    const first = read();
    expect(runtime.isUnlocked()).toBe(false);
    await Promise.all([first, read()]);
    expect((await read()).models).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(() => catalog.validate('gemini-4-argon', 'xhigh')).toThrow(/Unsupported effort/);
    expect(JSON.stringify(await first)).not.toContain('test-key');
  } finally {
    process.env.PATH = origPath;
    fetch.mockRestore();
  }
});

it('returns selectable fallback and live CLI models while busy on cold start without spawning Codex during active Codex runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-catalog-busy-'));
  const fakeAgy = path.join(dir, 'agy');
  fs.writeFileSync(
    fakeAgy,
    `#!${process.execPath}\nif (process.argv[2] === 'models') { console.log('gemini-4-neon-high\\tGemini Neon (High)'); process.exit(0); }\n`,
    { mode: 0o755 }
  );
  const fp = '2'.repeat(64);
  const { vault, clientUnlockKeys } = createEncryptedVault('', [{ label: 'pc', fingerprint: fp }]);
  const runtime = new RuntimeKeyVault(vault);
  runtime.importCodex(fp, clientUnlockKeys.pc, {
    accessToken: 'test.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.sig',
    chatgptAccountId: 'acct-1'
  });
  runtime.unlock(fp, clientUnlockKeys.pc);

  const origPath = process.env.PATH;
  const origAgyBin = process.env.MILO_AGY_BIN;
  process.env.PATH = '';
  process.env.MILO_AGY_BIN = fakeAgy;
  try {
    const catalog = new ModelCatalog();
    const codexBusyQueue = {
      isProcessing: () => true,
      isCodexProcessing: () => true
    } as unknown as QueueManager;

    const result = await catalog.read(runtime, codexBusyQueue, fp);
    expect(result.stale).toEqual(['codex']);
    expect(result.models.map((m) => m.id)).toEqual(['codex:gpt-6.3-astra', 'agy:gemini-4-neon']);
    // Stale fallback must not poison cache-based validation for other valid Codex models.
    expect(() => catalog.validate('codex:gpt-6.4-pro', 'high')).not.toThrow();
  } finally {
    process.env.PATH = origPath;
    if (origAgyBin === undefined) delete process.env.MILO_AGY_BIN;
    else process.env.MILO_AGY_BIN = origAgyBin;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
