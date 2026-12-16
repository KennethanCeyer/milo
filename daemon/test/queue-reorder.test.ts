import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const FP = crypto.createHash('sha256').update('reorder-client').digest('hex');

function createHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-reorder-test-'));
  const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
  const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyTEST_REORDER_KEY_1234', [
    { label: 'iphone', fingerprint: FP }
  ]);
  const runtime = new RuntimeKeyVault(vault);
  const executionOrder: string[] = [];
  const gates = new Map<string, () => void>();

  const provider: ModelProvider = {
    async *streamTurn(params): AsyncIterable<StreamChunk> {
      const prompt = params.history.filter((m) => m.role === 'user').pop()?.text ?? '';
      executionOrder.push(prompt);
      if (prompt.startsWith('HOLD:')) {
        await new Promise<void>((resolve) => {
          gates.set(prompt, resolve);
        });
      }
      yield { kind: 'text', text: `Done ${prompt}` };
    }
  };

  const runner = new AgentRunner({ workspace, provider });
  const queue = new QueueManager({
    db,
    vault: runtime,
    runner,
    autoLockOnDrain: false,
    maxConcurrentSessions: 6
  });
  const mcp = new McpHandler({ queue, workspace, vault: runtime, db });

  return {
    tmp,
    db,
    workspace,
    runtime,
    unlockKey: clientUnlockKeys['iphone'],
    queue,
    mcp,
    executionOrder,
    gates,
    cleanup: () => {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

describe('Queue reordering fairness, concurrency & edge cases', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('preserves other sessions global queue slots when reordering a single session subset', () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const p = h.db.createProject({ name: 'Milo', directory: 'repos/milo' });
    const sesA = h.db.createSession({ projectId: p.id, title: 'Session A' });
    const sesB = h.db.createSession({ projectId: p.id, title: 'Session B' });

    // Vault stays locked so all tasks remain queued in deterministic interleaved global order:
    // Global slots: [A1 (pos 1), B1 (pos 2), A2 (pos 3), B2 (pos 4), B3 (pos 5)]
    const a1 = h.db.createTask({ prompt: 'A1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesA.id });
    const b1 = h.db.createTask({ prompt: 'B1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesB.id });
    const a2 = h.db.createTask({ prompt: 'A2', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesA.id });
    const b2 = h.db.createTask({ prompt: 'B2', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesB.id });
    const b3 = h.db.createTask({ prompt: 'B3', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesB.id });

    // Reorder Session B only: move B3 to top of Session B -> [B3, B1, B2]
    const updated = h.db.reorderQueuedTasks([b3.id, b1.id, b2.id], sesB.id);
    const queuedGlobal = updated
      .filter((t) => t.status === 'queued')
      .sort((x, y) => x.position - y.position)
      .map((t) => t.prompt);

    // Session A's tasks MUST remain untouched at slots 0 and 2!
    // Session B's tasks permute in-place across slots 1, 3, 4!
    expect(queuedGlobal).toEqual(['A1', 'B3', 'A2', 'B1', 'B2']);
    expect(h.db.getNextQueuedTask([sesA.id])?.id).toBe(b3.id);
    expect(h.db.getNextQueuedTask([sesB.id])?.id).toBe(a1.id);

    // Even WITHOUT sessionId, subset reorder preserves global slots
    const updated2 = h.db.reorderQueuedTasks([a2.id, a1.id]);
    const queuedGlobal2 = updated2
      .filter((t) => t.status === 'queued')
      .sort((x, y) => x.position - y.position)
      .map((t) => t.prompt);
    expect(queuedGlobal2).toEqual(['A2', 'B3', 'A1', 'B1', 'B2']);

    // Explicit sessionId scope blocks cross-session IDs from being reordered
    const updated3 = h.db.reorderQueuedTasks([a1.id, b2.id, b1.id, b3.id], sesB.id);
    const queuedGlobal3 = updated3
      .filter((t) => t.status === 'queued')
      .sort((x, y) => x.position - y.position)
      .map((t) => t.prompt);
    expect(queuedGlobal3).toEqual(['A2', 'B2', 'A1', 'B1', 'B3']);
  });

  it('handles full global reorder, duplicates, unknown IDs, running transitions, and newly enqueued tasks safely', () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    const ses = h.db.createSession({ projectId: null, title: 'General' });
    const t1 = h.db.createTask({ prompt: 'T1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: ses.id });
    const t2 = h.db.createTask({ prompt: 'T2', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: ses.id });
    const t3 = h.db.createTask({ prompt: 'T3', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: ses.id });
    const t4 = h.db.createTask({ prompt: 'T4', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: ses.id });

    // Simulate T1 moving to running right before stale reorder arrives, plus T4 newly enqueued not in orderedIds
    h.db.updateTaskStatus(t1.id, 'running');

    // Stale client sends [T3, T1 (already running!), T2, T3 (duplicate), unknown_id]
    const tasks = h.db.reorderQueuedTasks([t3.id, t1.id, t2.id, t3.id, 'tsk_ghost']);
    const queuedPrompts = tasks
      .filter((t) => t.status === 'queued')
      .sort((a, b) => a.position - b.position)
      .map((t) => t.prompt);

    // T3 and T2 swapped cleanly, T4 stayed at the end, T1 stayed running!
    expect(queuedPrompts).toEqual(['T3', 'T2', 'T4']);
    expect(h.db.getTask(t1.id)?.status).toBe('running');

    // Empty reorder is a safe no-op that preserves order
    const noop = h.db.reorderQueuedTasks([]);
    expect(
      noop.filter((t) => t.status === 'queued').sort((a, b) => a.position - b.position).map((t) => t.prompt)
    ).toEqual(['T3', 'T2', 'T4']);

    // Full global reorder moves T4 to top
    const full = h.db.reorderQueuedTasks([t4.id, t2.id, t3.id]);
    expect(
      full.filter((t) => t.status === 'queued').sort((a, b) => a.position - b.position).map((t) => t.prompt)
    ).toEqual(['T4', 'T2', 'T3']);
  });

  it('broadcasts queue_updated and executes tasks in updated session priority via QueueManager and MCP', async () => {
    const h = createHarness();
    cleanups.push(h.cleanup);

    h.runtime.unlock(FP, h.unlockKey);
    const ses = h.db.createSession({ projectId: null, title: 'Priority Run' });
    const broadcasts: string[] = [];
    const onStream = (ev: { event: string }) => {
      broadcasts.push(ev.event);
    };
    h.queue.on('stream', onStream);

    const t1 = h.queue.enqueue({ prompt: 'HOLD:first', clientCn: 'iphone', sessionId: ses.id });
    const t2 = h.queue.enqueue({ prompt: 'second', clientCn: 'iphone', sessionId: ses.id });
    const t3 = h.queue.enqueue({ prompt: 'third', clientCn: 'iphone', sessionId: ses.id });
    const t4 = h.queue.enqueue({ prompt: 'fourth', clientCn: 'iphone', sessionId: ses.id });

    await new Promise((r) => setTimeout(r, 40));
    expect(h.queue.getActiveTaskIds()).toContain(t1.id);

    // Reorder via MCP agent_reorder_queue with sessionId -> move t4 to top of pending queue
    const mcpRes = await h.mcp.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'agent_reorder_queue',
          arguments: { orderedIds: [t4.id, t3.id, t2.id], sessionId: ses.id }
        }
      },
      { clientCn: 'iphone', fingerprint: FP }
    );
    expect(mcpRes?.error).toBeUndefined();
    expect(broadcasts).toContain('queue_updated');

    // Release running task and verify execution follows new priority
    h.gates.get('HOLD:first')?.();
    await h.queue.waitForIdle();
    h.queue.off('stream', onStream);

    expect(h.executionOrder).toEqual(['HOLD:first', 'fourth', 'third', 'second']);
  });

  it('supports both PATCH /api/queue/reorder and POST /api/tasks/reorder with sessionId over HTTP', async () => {
    const h = createHarness();
    const secret = 'test-proxy-secret-reorder';
    const server = new DaemonServer({
      db: h.db,
      vault: h.runtime,
      queue: h.queue,
      workspace: h.workspace,
      mcp: h.mcp,
      trustedProxySecret: secret
    });
    const { port } = await server.listen(0, '127.0.0.1');
    cleanups.push(async () => {
      await server.close();
      h.cleanup();
    });

    const sesA = h.db.createSession({ projectId: null, title: 'HTTP A' });
    const sesB = h.db.createSession({ projectId: null, title: 'HTTP B' });
    const a1 = h.db.createTask({ prompt: 'A1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesA.id });
    const b1 = h.db.createTask({ prompt: 'B1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesB.id });
    const b2 = h.db.createTask({ prompt: 'B2', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'iphone', sessionId: sesB.id });

    const headers = {
      'Content-Type': 'application/json',
      'X-Proxy-Secret': secret,
      'X-Client-Cert-Verify': 'SUCCESS',
      'X-Client-Cert-Fingerprint': FP,
      'X-Client-Cert-Cn': 'iphone'
    };

    const r1 = await fetch(`http://127.0.0.1:${port}/api/queue/reorder`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ orderedIds: [b2.id, b1.id], sessionId: sesB.id })
    });
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as { tasks: Array<{ id: string; status: string; position: number }> };
    expect(
      body1.tasks.filter((t) => t.status === 'queued').sort((x, y) => x.position - y.position).map((t) => t.id)
    ).toEqual([a1.id, b2.id, b1.id]);

    const r2 = await fetch(`http://127.0.0.1:${port}/api/tasks/reorder`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ orderedIds: [b1.id, b2.id], sessionId: sesB.id })
    });
    expect(r2.status).toBe(200);
    const body2 = (await r2.json()) as { tasks: Array<{ id: string; status: string; position: number }> };
    expect(
      body2.tasks.filter((t) => t.status === 'queued').sort((x, y) => x.position - y.position).map((t) => t.id)
    ).toEqual([a1.id, b1.id, b2.id]);
  });
});
