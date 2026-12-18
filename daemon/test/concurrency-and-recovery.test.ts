import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createUnlockedVault(_dir: string) {
  const fp = crypto.createHash('sha256').update('stress-client').digest('hex');
  const { vault: fileVault, clientUnlockKeys } = createEncryptedVault('fake-gemini-key', [
    { label: 'stress-client', fingerprint: fp }
  ]);
  const unlockKey = clientUnlockKeys['stress-client'];
  const vault = new RuntimeKeyVault(fileVault);
  vault.unlock(fp, unlockKey);
  return { vault, fp, unlockKey };
}

interface ParsedSseEvent {
  id: number | null;
  event: string;
  data: Record<string, unknown>;
}

function collectSseFrames(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  waitMs: number
): Promise<ParsedSseEvent[]> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      let buf = '';
      const events: ParsedSseEvent[] = [];
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id: number | null = null;
          let event = 'message';
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('id:')) id = Number(line.slice(3).trim());
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            try {
              events.push({ id, event, data: JSON.parse(dataRaw) as Record<string, unknown> });
            } catch {
              // ignore non-JSON frames
            }
          }
          idx = buf.indexOf('\n\n');
        }
      });
      setTimeout(() => {
        req.destroy();
        resolve(events);
      }, waitMs);
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return;
      reject(err);
    });
    req.end();
  });
}

function httpJson(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : {} });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('SQLite concurrency stress, crash recovery policies, and SSE Last-Event-ID backfill', () => {
  it('handles parallel workers, 4 concurrent SSE subscribers, and rapid queue mutations with zero SQLITE_BUSY', async () => {
    const dir = mkTmp('milo-stress-');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    const { vault, fp, unlockKey } = createUnlockedVault(dir);
    const workspace = new WorkspaceManager(wsDir);

    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        await new Promise((r) => setTimeout(r, 15));
        if (params.signal.aborted) throw new Error('ABORTED');
        yield { kind: 'thought', text: 'Working concurrently...' };
        yield { kind: 'text', text: `Done: ${params.history[0]?.text?.slice(0, 40) ?? ''}` };
      }
    };
    const runner = new AgentRunner({ workspace, provider, maxRetries: 1, streamInactivityTimeoutMs: 5000 });
    const queue = new QueueManager({
      db,
      vault,
      runner,
      maxConcurrentSessions: 6,
      autoLockOnDrain: false
    });
    const proxySecret = 'stress-proxy-secret';
    const server = new DaemonServer({ db, vault, workspace, queue, trustedProxySecret: proxySecret });
    const bound = await server.listen(0);
    const authHeaders = {
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'stress-client',
      'x-client-unlock-key': unlockKey
    };

    try {
      // Open 4 concurrent SSE subscribers while saturating mutations
      const ssePromises = [0, 1, 2, 3].map(() => collectSseFrames(bound.port, '/api/events', authHeaders, 700));

      // Create 8 sessions concurrently
      const sessionRes = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          httpJson(bound.port, 'POST', '/api/sessions', authHeaders, { title: `Stress Session ${i}` })
        )
      );
      expect(sessionRes.every((r) => r.status === 201)).toBe(true);
      const sessionIds = sessionRes.map((r) => (r.json.session as { id: string }).id);

      // Rapidly enqueue 24 tasks across 8 sessions + interleave steers, reorders, and cancels
      const enqueuePromises = [];
      for (let i = 0; i < 24; i += 1) {
        enqueuePromises.push(
          httpJson(bound.port, 'POST', '/api/queue', authHeaders, {
            sessionId: sessionIds[i % sessionIds.length],
            prompt: `Concurrent task #${i} (${crypto.randomBytes(3).toString('hex')})`,
            model: 'gemini-4-neon',
            clientRequestId: `stress-req-${i}`
          })
        );
      }
      const enqueued = await Promise.all(enqueuePromises);
      expect(enqueued.every((r) => r.status === 201)).toBe(true);
      const taskIds = enqueued.map((r) => (r.json.task as { id: string }).id);

      // Concurrently mutate queue (steer, reorder, cancel last two)
      await Promise.all([
        httpJson(bound.port, 'POST', `/api/queue/${taskIds[0]}/steer`, authHeaders, { message: 'Keep response concise' }),
        httpJson(bound.port, 'PATCH', '/api/queue/reorder', authHeaders, { orderedIds: [...taskIds].reverse() }),
        httpJson(bound.port, 'DELETE', `/api/queue/${taskIds[23]}`, authHeaders),
        httpJson(bound.port, 'GET', '/api/queue', authHeaders),
        httpJson(bound.port, 'GET', '/api/status', authHeaders)
      ]);

      await queue.waitForIdle();
      const sseResults = await Promise.all(ssePromises);
      for (const frames of sseResults) {
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.some((f) => f.event === 'snapshot')).toBe(true);
      }

      const finalTasks = db.listTasks(100);
      const completed = finalTasks.filter((t) => t.status === 'completed');
      const failed = finalTasks.filter((t) => t.status === 'failed');
      expect(failed).toHaveLength(0);
      expect(completed.length).toBeGreaterThanOrEqual(22);
      expect(db.ping()).toBe(true);
    } finally {
      await server.close();
      await queue.beginGracefulDrain(1000);
      db.close();
    }
  });

  it('enforces configurable crash recovery orphan policies (auto_resume vs mark_failed)', async () => {
    const dir = mkTmp('milo-crash-rec-');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const dbPath = path.join(dir, 'daemon.sqlite');
    const { vault, fp, unlockKey } = createUnlockedVault(dir);
    const workspace = new WorkspaceManager(wsDir);
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        yield { kind: 'text', text: 'Recovered and completed!' };
      }
    };
    const runner = new AgentRunner({ workspace, provider });

    // 1. Simulate crash mid-task with auto_resume (default)
    const db1 = new DaemonDatabase(dbPath);
    const ses = db1.createSession({ title: 'Crash Recovery Session' });
    const tAuto = db1.createTask({ prompt: 'Task interrupted by crash', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'op', sessionId: ses.id });
    db1.claimTaskForExecution(tAuto.id, 'dead-inst-1');
    db1.saveTaskCheckpoint(tAuto.id, {
      version: 1,
      engine: 'gemini',
      turn: 2,
      history: [{ role: 'user', text: 'Task interrupted by crash' }],
      totalAssistantText: 'Partial before crash',
      updatedAt: new Date().toISOString()
    });
    db1.close();

    // Restart with new QueueManager -> auto_resume recovers orphan task to queued and completes it
    const db2 = new DaemonDatabase(dbPath);
    const q2 = new QueueManager({ db: db2, vault, runner, instanceId: 'inst-2', autoLockOnDrain: false });
    expect(q2.getCrashRecoveryPolicy()).toBe('auto_resume');
    expect(db2.getTask(tAuto.id)?.status).toBe('queued');
    q2.triggerWorker();
    await q2.waitForIdle();
    expect(db2.getTask(tAuto.id)?.status).toBe('completed');

    // 2. Switch policy to mark_failed via REST API and simulate another abrupt crash
    const proxySecret = 'rec-proxy-secret';
    const srv = new DaemonServer({ db: db2, vault, workspace, queue: q2, trustedProxySecret: proxySecret });
    const bound = await srv.listen(0);
    const authHeaders = {
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'op',
      'x-client-unlock-key': unlockKey
    };
    const getPol = await httpJson(bound.port, 'GET', '/api/settings/recovery', authHeaders);
    expect(getPol.status).toBe(200);
    expect(getPol.json.policy).toBe('auto_resume');

    const badPol = await httpJson(bound.port, 'PATCH', '/api/settings/recovery', authHeaders, { policy: 'invalid_mode' });
    expect(badPol.status).toBe(400);

    const setPol = await httpJson(bound.port, 'PATCH', '/api/settings/recovery', authHeaders, { policy: 'mark_failed' });
    expect(setPol.status).toBe(200);
    expect(setPol.json.policy).toBe('mark_failed');
    await srv.close();
    await q2.beginGracefulDrain(1000);

    const tFail = db2.createTask({ prompt: 'Orphan task under mark_failed', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'op', sessionId: ses.id });
    db2.claimTaskForExecution(tFail.id, 'dead-inst-2');
    db2.close();

    const db3 = new DaemonDatabase(dbPath);
    const q3 = new QueueManager({ db: db3, vault, runner, instanceId: 'inst-3', autoLockOnDrain: false });
    expect(q3.getCrashRecoveryPolicy()).toBe('mark_failed');
    const failedTask = db3.getTask(tFail.id);
    expect(failedTask?.status).toBe('failed');
    expect(failedTask?.error).toContain('mark_failed');
    await q3.beginGracefulDrain(1000);
    db3.close();
  });

  it('replays missed SSE events losslessly via Last-Event-ID header and query param with zero duplicates', async () => {
    const dir = mkTmp('milo-sse-replay-');
    const wsDir = path.join(dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    const { vault, fp, unlockKey } = createUnlockedVault(dir);
    const workspace = new WorkspaceManager(wsDir);
    const runner = new AgentRunner({ workspace });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
    const proxySecret = 'sse-secret';
    const server = new DaemonServer({ db, vault, workspace, queue, trustedProxySecret: proxySecret });
    const bound = await server.listen(0);
    const authHeaders = {
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'sse-client',
      'x-client-unlock-key': unlockKey
    };

    try {
      // Seed baseline events before disconnect
      const ev1 = db.appendStreamEvent('task_event', { taskId: 't1', seq: 1 });
      const ev2 = db.appendStreamEvent('task_event', { taskId: 't1', seq: 2 });
      expect(ev2.id).toBeGreaterThan(ev1.id);

      // Emit 10 events while client is disconnected
      const emittedIds: number[] = [];
      for (let i = 3; i <= 12; i += 1) {
        const logged = db.appendStreamEvent('task_event', { taskId: 't1', seq: i });
        emittedIds.push(logged.id);
      }

      // Reconnect using Last-Event-ID header
      const replayedViaHeader = await collectSseFrames(
        bound.port,
        '/api/events',
        { ...authHeaders, 'last-event-id': String(ev2.id) },
        200
      );
      const taskEventsHeader = replayedViaHeader.filter((e) => e.event === 'task_event');
      expect(taskEventsHeader.map((e) => e.id)).toEqual(emittedIds);
      expect(taskEventsHeader.map((e) => e.data.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(new Set(taskEventsHeader.map((e) => e.id)).size).toBe(10);
      expect(replayedViaHeader.some((e) => e.event === 'snapshot')).toBe(true);

      // Reconnect using ?lastEventId= query param (EventSource browser reconnect path)
      const replayedViaQuery = await collectSseFrames(
        bound.port,
        `/api/events?lastEventId=${emittedIds[4]}`,
        authHeaders,
        200
      );
      const taskEventsQuery = replayedViaQuery.filter((e) => e.event === 'task_event');
      expect(taskEventsQuery.map((e) => e.id)).toEqual(emittedIds.slice(5));
      expect(taskEventsQuery.map((e) => e.data.seq)).toEqual([8, 9, 10, 11, 12]);
    } finally {
      await server.close();
      await queue.beginGracefulDrain(1000);
      db.close();
    }
  });
});
