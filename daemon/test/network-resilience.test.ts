import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, isTransientProviderError, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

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
        method,
        path: reqPath,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Network resilience, mid-stream recovery, task retry backoff, and API idempotency', () => {
  it('accurately classifies transient network/provider failures vs permanent auth/validation errors', () => {
    expect(isTransientProviderError(new Error('fetch failed'))).toBe(true);
    expect(isTransientProviderError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }))).toBe(true);
    expect(isTransientProviderError(new Error('other side closed'))).toBe(true);
    expect(isTransientProviderError(new Error('STREAM_STALLED: No response from model provider for 90s'))).toBe(true);
    expect(isTransientProviderError(new Error('503 Service Unavailable'))).toBe(true);
    expect(isTransientProviderError(new Error('429 Too Many Requests'))).toBe(true);
    expect(isTransientProviderError(new Error('Codex disconnected before completion.'))).toBe(true);
    expect(isTransientProviderError(new Error('Codex usage limit reached. Try again later.'))).toBe(true);

    expect(isTransientProviderError(new Error('401 Unauthorized: API_KEY_INVALID'))).toBe(false);
    expect(isTransientProviderError(new Error('403 Permission denied'))).toBe(false);
    expect(isTransientProviderError(new Error('Codex login expired. Reconnect Codex in the Milo vault.'))).toBe(false);
    expect(isTransientProviderError(new Error('CANCELLED'))).toBe(false);
  });

  it('preserves partial output on mid-stream network drop and continues seamlessly to completion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-midstream-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = 'd'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-key', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    let callCount = 0;
    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        callCount += 1;
        if (callCount === 1) {
          yield { kind: 'text', text: 'First half of the answer.' };
          throw new Error('socket hang up (ECONNRESET)');
        }
        // Verify continuation notice was injected with the partial text preserved
        const serialized = JSON.stringify(params.history);
        expect(serialized).toContain('First half of the answer.');
        expect(serialized).toContain('network connection dropped mid-response');
        yield { kind: 'text', text: 'Second half completed cleanly.' };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider, maxRetries: 2, retryBaseDelayMs: 20 });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });

    try {
      const task = queue.enqueue({ prompt: 'Write a resilient report', clientCn: 'dev' });
      await queue.waitForIdle();

      const detail = db.getTaskDetail(task.id)!;
      expect(detail.status).toBe('completed');
      expect(callCount).toBe(2);
      const output = detail.events
        .filter((e) => e.type === 'content_delta')
        .map((e) => String(e.payload.text))
        .join('');
      expect(output).toContain('First half of the answer.');
      expect(output).toContain('Second half completed cleanly.');
      expect(db.getTaskCheckpoint(task.id)).toBeNull();
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects half-open stalled streams via inactivity watchdog and auto-recovers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-stall-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = 'e'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-key', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    let attempts = 0;
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        attempts += 1;
        if (attempts === 1) {
          // Hang silently forever without resolving next chunk
          await new Promise<void>(() => {});
        }
        yield { kind: 'text', text: 'Recovered after stream stall.' };
      }
    };

    const runner = new AgentRunner({
      workspace: ws,
      provider,
      maxRetries: 2,
      retryBaseDelayMs: 20,
      streamInactivityTimeoutMs: 80
    });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });

    try {
      const task = queue.enqueue({ prompt: 'Survive silent TCP stall', clientCn: 'dev' });
      await waitFor(() => db.getTask(task.id)?.status === 'completed', 4000);

      expect(attempts).toBe(2);
      const detail = db.getTaskDetail(task.id)!;
      const thoughts = detail.events
        .filter((e) => e.type === 'thought_delta')
        .map((e) => String(e.payload.text))
        .join('');
      expect(thoughts).toContain('STREAM_STALLED');
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves checkpoint across multi-attempt task-level network outage, keeps vault unlocked, and succeeds when network returns', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-outage-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = 'f'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-key', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    let turnCalls = 0;
    let fileWriteCalls = 0;
    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        turnCalls += 1;
        if (turnCalls === 1) {
          fileWriteCalls += 1;
          yield {
            kind: 'function_call',
            name: 'write_file',
            args: { path: 'progress.txt', content: 'step1-done' }
          };
          return;
        }
        if (turnCalls === 2 || turnCalls === 3) {
          // Simulate prolonged network outage after tool execution already saved checkpoint
          throw new Error('fetch failed (ENETUNREACH)');
        }
        // Network is back: checkpoint must still have tool result from turn 1
        expect(JSON.stringify(params.history)).toContain('progress.txt');
        yield { kind: 'text', text: 'All steps verified and completed after network outage.' };
      }
    };

    // Disable inline retries to exercise QueueManager task-level durable backoff retries directly
    const runner = new AgentRunner({ workspace: ws, provider, maxRetries: 0 });
    const queue = new QueueManager({
      db,
      vault,
      runner,
      autoLockOnDrain: true,
      retryBaseDelayMs: 40,
      retryMaxDelayMs: 120,
      defaultMaxTaskRetries: 5
    });

    try {
      const task = queue.enqueue({ prompt: 'Write progress.txt and verify', clientCn: 'dev' });

      // Wait until the task has survived both outage failures and completed
      await waitFor(() => db.getTask(task.id)?.status === 'completed', 4000);

      const detail = db.getTaskDetail(task.id)!;
      expect(detail.status).toBe('completed');
      expect(detail.retryCount).toBe(2);
      expect(fileWriteCalls).toBe(1);
      expect(fs.readFileSync(path.join(tmp, 'progress.txt'), 'utf8')).toBe('step1-done');

      // Retry scheduled events were recorded for UI visibility
      const retryEvents = detail.events.filter(
        (e) => e.type === 'status' && e.payload.reason === 'retry_scheduled'
      );
      expect(retryEvents.length).toBe(2);
      expect(db.getTaskCheckpoint(task.id)).toBeNull();
      // Once completed and queue fully drained, autoLockOnDrain locks the vault cleanly
      await waitFor(() => !vault.isUnlocked(), 2000);
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails immediately without retrying on permanent auth errors (401)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-perm-err-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = '1'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('bad-api-key-test', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    let calls = 0;
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        calls += 1;
        throw new Error('401 Unauthorized: API_KEY_INVALID');
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider, maxRetries: 3, retryBaseDelayMs: 10 });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false, retryBaseDelayMs: 20 });

    try {
      const task = queue.enqueue({ prompt: 'Hello', clientCn: 'dev' });
      await queue.waitForIdle();
      const finished = db.getTask(task.id)!;
      expect(finished.status).toBe('failed');
      expect(finished.retryCount).toBe(0);
      expect(calls).toBe(1);
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces idempotency on POST /api/queue and /steer and supports POST /api/queue/:id/retry-now', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-idemp-api-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = '2'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-key', [
      { label: 'phone', fingerprint: fp }
    ]);
    const unlockKey = clientUnlockKeys.phone;
    const vault = new RuntimeKeyVault(vaultFile);

    let attempt = 0;
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('fetch failed (ETIMEDOUT)');
        }
        yield { kind: 'text', text: 'Immediate retry succeeded.' };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider, maxRetries: 0 });
    // Use a long 60s backoff so we can prove POST /retry-now bypasses backoff immediately
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false, retryBaseDelayMs: 60_000 });
    const proxySecret = 'resilience-secret';
    const server = new DaemonServer({
      db,
      vault,
      workspace: ws,
      queue,
      trustedProxySecret: proxySecret
    });

    try {
      const bound = await server.listen(0, '127.0.0.1');
      const headers = {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': fp,
        'x-client-cert-cn': 'phone',
        'x-client-unlock-key': unlockKey
      };

      const reqId = 'req_client_idemp_001';
      const first = await httpJson(
        bound.port,
        'POST',
        '/api/queue',
        { ...headers, 'x-idempotency-key': reqId },
        { prompt: 'Must never duplicate', clientRequestId: reqId }
      );
      expect(first.status).toBe(201);
      const taskId = (first.json.task as { id: string }).id;

      // Retry the exact same HTTP request as if the first response dropped over mobile LTE
      const second = await httpJson(
        bound.port,
        'POST',
        '/api/queue',
        { ...headers, 'x-idempotency-key': reqId },
        { prompt: 'Must never duplicate', clientRequestId: reqId }
      );
      expect(second.status).toBe(200);
      expect(second.json.deduplicated).toBe(true);
      expect((second.json.task as { id: string }).id).toBe(taskId);
      expect(db.listTasks().length).toBe(1);

      // Wait until first attempt hits ETIMEDOUT and enters 60s backoff
      await waitFor(() => {
        const t = db.getTask(taskId);
        return t?.status === 'queued' && t.retryCount === 1 && Boolean(t.nextRetryAt);
      }, 3000);

      // Steering idempotency on the backoff-queued task
      const steerReqId = 'req_steer_001';
      const s1 = await httpJson(bound.port, 'POST', `/api/queue/${taskId}/steer`, headers, {
        message: 'Also double-check edge cases',
        clientRequestId: steerReqId
      });
      const s2 = await httpJson(bound.port, 'POST', `/api/queue/${taskId}/steer`, headers, {
        message: 'Also double-check edge cases',
        clientRequestId: steerReqId
      });
      expect(s1.status).toBe(201);
      expect(s2.status).toBe(201);
      expect((s1.json.steering as { id: string }).id).toBe((s2.json.steering as { id: string }).id);
      expect(db.getAllSteerings(taskId).length).toBe(1);

      // Trigger immediate retry bypassing the 60s backoff
      const retryNowRes = await httpJson(bound.port, 'POST', `/api/queue/${taskId}/retry-now`, headers);
      expect(retryNowRes.status).toBe(200);
      await waitFor(() => db.getTask(taskId)?.status === 'completed', 3000);
    } finally {
      await queue.beginGracefulDrain(1000);
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
