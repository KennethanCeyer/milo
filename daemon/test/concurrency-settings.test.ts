import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { DEFAULT_MAX_CONCURRENT_SESSIONS, MAX_CONCURRENT_SESSIONS, QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const FP = crypto.createHash('sha256').update('concurrency-client').digest('hex');

function makeVault() {
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyCONCURRENCY_TEST_KEY_999', [
    { label: 'mac', fingerprint: FP }
  ]);
  const runtime = new RuntimeKeyVault(vault);
  return { runtime, unlockKey: clientUnlockKeys['mac'] };
}

describe('Parallel session concurrency configuration and live dispatch', () => {
  it('defaults to 6 concurrent sessions with parallel Codex enabled, persists across restarts, and immediately dispatches queued sessions on increase', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-concurrency-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    try {
      const db = new DaemonDatabase(dbPath);
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime, unlockKey } = makeVault();

      let active = 0;
      let peak = 0;
      let releaseAll!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });

      const provider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          active += 1;
          peak = Math.max(peak, active);
          try {
            if (peak >= 4) releaseAll();
            await Promise.race([gate, new Promise((r) => setTimeout(r, 400))]);
            yield { kind: 'text', text: `ok:${params.history[0]?.text ?? ''}` };
          } finally {
            active -= 1;
          }
        }
      };

      const runner = new AgentRunner({ workspace, provider });
      const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

      expect(queue.getConcurrencyConfig()).toEqual({
        maxConcurrentSessions: DEFAULT_MAX_CONCURRENT_SESSIONS,
        allowConcurrentCodex: true,
        activeSessions: 0,
        min: 1,
        max: MAX_CONCURRENT_SESSIONS
      });

      // Lower limit to 1 first, enqueue 4 sessions across 4 different projects
      queue.updateConcurrencyConfig({ maxConcurrentSessions: 1 });
      runtime.unlock(FP, unlockKey);

      const sessions = [1, 2, 3, 4].map((i) => {
        const p = db.createProject({ name: `Proj ${i}`, directory: '' });
        return db.createSession({ projectId: p.id, title: `Session ${i}` });
      });

      for (let i = 0; i < sessions.length; i += 1) {
        queue.enqueue({ prompt: `run-${i + 1}`, sessionId: sessions[i].id, clientCn: 'mac' });
      }

      await new Promise((r) => setTimeout(r, 35));
      expect(queue.getActiveTaskIds()).toHaveLength(1);

      // Increasing concurrency while tasks are queued immediately dispatches waiting sessions
      const updated = queue.updateConcurrencyConfig({ maxConcurrentSessions: 6 });
      expect(updated.maxConcurrentSessions).toBe(6);

      await queue.waitForIdle();
      expect(peak).toBe(4);

      // Verify validation bounds
      expect(() => queue.updateConcurrencyConfig({ maxConcurrentSessions: 0 })).toThrow(/between 1 and 16/);
      expect(() => queue.updateConcurrencyConfig({ maxConcurrentSessions: 17 })).toThrow(/between 1 and 16/);
      expect(() => queue.updateConcurrencyConfig({ maxConcurrentSessions: 2.5 })).toThrow(/between 1 and 16/);

      // Persist allowConcurrentCodex=false and maxConcurrentSessions=10 across restart
      queue.updateConcurrencyConfig({ maxConcurrentSessions: 10, allowConcurrentCodex: false });
      db.close();

      const dbReloaded = new DaemonDatabase(dbPath);
      const queueReloaded = new QueueManager({ db: dbReloaded, vault: runtime, runner });
      expect(queueReloaded.getConcurrencyConfig()).toMatchObject({
        maxConcurrentSessions: 10,
        allowConcurrentCodex: false
      });
      dbReloaded.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('controls Codex parallel vs serialized scheduling via allowConcurrentCodex', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-codex-conc-'));
    try {
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime, unlockKey } = makeVault();
      runtime.importCodex(FP, unlockKey, {
        accessToken: 'hdr.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.sig',
        chatgptAccountId: 'acct-1'
      });

      const p1 = db.createProject({ name: 'Alpha', directory: '' });
      const p2 = db.createProject({ name: 'Beta', directory: '' });
      const s1 = db.createSession({ projectId: p1.id, title: 'Codex A' });
      const s2 = db.createSession({ projectId: p2.id, title: 'Codex B' });

      let running = 0;
      let peakParallel = 0;
      let peakSerialized = 0;
      let releaseParallel!: () => void;
      const parallelGate = new Promise<void>((r) => { releaseParallel = r; });

      const fakeRunner = {
        async runTask(opts: { prompt: string; callbacks: { onContentDelta: (t: string) => void } }) {
          running += 1;
          if (opts.prompt.startsWith('par-')) {
            peakParallel = Math.max(peakParallel, running);
            if (peakParallel >= 2) releaseParallel();
            await Promise.race([parallelGate, new Promise((r) => setTimeout(r, 300))]);
          } else {
            peakSerialized = Math.max(peakSerialized, running);
            await new Promise((r) => setTimeout(r, 40));
          }
          opts.callbacks.onContentDelta('done');
          running -= 1;
        }
      } as unknown as AgentRunner;

      const queue = new QueueManager({ db, vault: runtime, runner: fakeRunner, autoLockOnDrain: false });
      runtime.unlock(FP, unlockKey);

      // Parallel Codex enabled (default): both Codex sessions run at the same time
      queue.enqueue({ prompt: 'par-1', model: 'codex:gpt-5', sessionId: s1.id, clientCn: 'mac' });
      queue.enqueue({ prompt: 'par-2', model: 'codex:gpt-5', sessionId: s2.id, clientCn: 'mac' });
      await queue.waitForIdle();
      expect(peakParallel).toBe(2);

      // Disable parallel Codex: Codex sessions serialize to 1
      queue.updateConcurrencyConfig({ allowConcurrentCodex: false });
      queue.enqueue({ prompt: 'ser-1', model: 'codex:gpt-5', sessionId: s1.id, clientCn: 'mac' });
      queue.enqueue({ prompt: 'ser-2', model: 'codex:gpt-5', sessionId: s2.id, clientCn: 'mac' });
      await queue.waitForIdle();
      expect(peakSerialized).toBe(1);

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes GET and PATCH /api/settings/concurrency and includes concurrency in /api/status', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-concurrency-http-'));
    try {
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime } = makeVault();
      const runner = new AgentRunner({ workspace });
      const queue = new QueueManager({ db, vault: runtime, runner });
      const secret = 'proxy-secret-conc';
      const server = new DaemonServer({ db, vault: runtime, workspace, queue, trustedProxySecret: secret });
      const { port } = await server.listen(0, '127.0.0.1');

      const headers = {
        'X-Proxy-Secret': secret,
        'X-Client-Cert-Verify': 'SUCCESS',
        'X-Client-Cert-Fingerprint': FP,
        'X-Client-Cert-Cn': 'mac',
        'Content-Type': 'application/json'
      };

      const stRes = await fetch(`http://127.0.0.1:${port}/api/status`, { headers });
      expect(stRes.status).toBe(200);
      const stJson = await stRes.json() as { concurrency: { maxConcurrentSessions: number; allowConcurrentCodex: boolean } };
      expect(stJson.concurrency.maxConcurrentSessions).toBe(7);
      expect(stJson.concurrency.allowConcurrentCodex).toBe(true);

      const getRes = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, { headers });
      expect(getRes.status).toBe(200);
      expect((await getRes.json() as { concurrency: { maxConcurrentSessions: number } }).concurrency.maxConcurrentSessions).toBe(7);

      const patchRes = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ maxConcurrentSessions: 12, allowConcurrentCodex: false })
      });
      expect(patchRes.status).toBe(200);
      const patched = await patchRes.json() as { concurrency: { maxConcurrentSessions: number; allowConcurrentCodex: boolean } };
      expect(patched.concurrency.maxConcurrentSessions).toBe(12);
      expect(patched.concurrency.allowConcurrentCodex).toBe(false);

      // Invalid requests rejected cleanly
      const badEmpty = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({})
      });
      expect(badEmpty.status).toBe(400);

      const badType = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ maxConcurrentSessions: 'many' })
      });
      expect(badType.status).toBe(400);

      const badCodexType = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ allowConcurrentCodex: 'yes' })
      });
      expect(badCodexType.status).toBe(400);

      const badMethod = await fetch(`http://127.0.0.1:${port}/api/settings/concurrency`, {
        method: 'DELETE',
        headers
      });
      expect(badMethod.status).toBe(405);

      await server.close();
      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
