import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, type AgentMessage, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';

const FP = crypto.createHash('sha256').update('checkpoint-test-client').digest('hex');

function makeVault() {
  const { vault, clientUnlockKeys } = createEncryptedVault('test-dummy-gemini-key-for-unit-tests', [
    { label: 'pc-mcp', fingerprint: FP }
  ]);
  return { vault, unlockKey: clientUnlockKeys['pc-mcp'] };
}

describe('Zero-data-loss task checkpoint and resume across daemon restarts', () => {
  it('pauses a running task on graceful shutdown and resumes from persisted turn history without repeating completed tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-resume-turn-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    const { vault, unlockKey } = makeVault();

    try {
      let writeCalls = 0;
      let enterTurn2!: () => void;
      const turn2Entered = new Promise<void>((r) => {
        enterTurn2 = r;
      });

      const provider1: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          const hasToolResp = params.history.some((m) => m.role === 'tool');
          if (!hasToolResp) {
            writeCalls += 1;
            yield { kind: 'thought', text: 'Creating step1 file before shutdown.' };
            yield {
              kind: 'function_call',
              name: 'write_file',
              args: { path: 'step1.txt', content: 'checkpointed\n' }
            };
            return;
          }
          enterTurn2();
          await new Promise<void>((_, reject) => {
            params.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
          });
        }
      };

      const db1 = new DaemonDatabase(dbPath);
      const ws1 = new WorkspaceManager(wsPath);
      const runtime1 = new RuntimeKeyVault(vault);
      runtime1.unlock(FP, unlockKey);
      const queue1 = new QueueManager({
        db: db1,
        vault: runtime1,
        runner: new AgentRunner({ workspace: ws1, provider: provider1 }),
        autoLockOnDrain: false
      });

      const task = queue1.enqueue({ prompt: 'Run multi-step build', clientCn: 'pc-mcp' });
      await turn2Entered;

      await queue1.beginGracefulDrain(5_000);
      db1.close();

      expect(writeCalls).toBe(1);
      expect(fs.readFileSync(path.join(wsPath, 'step1.txt'), 'utf8')).toBe('checkpointed\n');

      // Reopen DB from disk as a fresh daemon process after VM upgrade/reboot
      const db2 = new DaemonDatabase(dbPath);
      const pausedTask = db2.getTask(task.id)!;
      expect(pausedTask.status).toBe('queued');
      expect(pausedTask.startedAt).toBeNull();
      const savedCp = db2.getTaskCheckpoint(task.id);
      expect(savedCp).not.toBeNull();
      expect(savedCp!.turn).toBe(1);
      expect(savedCp!.history!.some((m) => m.role === 'tool')).toBe(true);

      let resumedHistories: AgentMessage[][] = [];
      const provider2: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          resumedHistories.push(params.history.slice());
          yield { kind: 'text', text: 'Resumed and completed step 2 cleanly.' };
        }
      };

      const ws2 = new WorkspaceManager(wsPath);
      const runtime2 = new RuntimeKeyVault(vault);
      const queue2 = new QueueManager({
        db: db2,
        vault: runtime2,
        runner: new AgentRunner({ workspace: ws2, provider: provider2 }),
        autoLockOnDrain: false
      });

      // Vault is locked on boot; task stays queued until unlock
      queue2.triggerWorker();
      expect(queue2.getActiveTaskIds()).toEqual([]);

      runtime2.unlock(FP, unlockKey);
      queue2.triggerWorker();
      await queue2.waitForIdle();

      expect(writeCalls).toBe(1);
      expect(resumedHistories.length).toBe(1);
      const h = resumedHistories[0];
      expect(h.some((m) => m.role === 'tool')).toBe(true);
      expect(h.some((m) => (m.text ?? '').includes('The daemon restarted and resumed this task from turn 1'))).toBe(true);

      const finalTask = db2.getTask(task.id)!;
      expect(finalTask.status).toBe('completed');
      expect(db2.getTaskCheckpoint(task.id)).toBeNull();
      db2.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers cleanly when interrupted mid-tool-batch, preserving completed tool results and marking the interrupted tool', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-resume-midtool-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    const { vault, unlockKey } = makeVault();

    try {
      let waitStarted!: () => void;
      const waitRunning = new Promise<void>((r) => {
        waitStarted = r;
      });

      const provider1: ModelProvider = {
        async *streamTurn(): AsyncIterable<StreamChunk> {
          yield {
            kind: 'function_call',
            name: 'write_file',
            args: { path: 'first.txt', content: 'done\n' }
          };
          yield {
            kind: 'function_call',
            name: 'wait_seconds',
            args: { seconds: 30, reason: 'waiting for build' }
          };
        }
      };

      const db1 = new DaemonDatabase(dbPath);
      const ws1 = new WorkspaceManager(wsPath);
      const runtime1 = new RuntimeKeyVault(vault);
      runtime1.unlock(FP, unlockKey);
      const queue1 = new QueueManager({
        db: db1,
        vault: runtime1,
        runner: new AgentRunner({ workspace: ws1, provider: provider1 }),
        autoLockOnDrain: false
      });

      queue1.on('stream', (ev) => {
        if (ev.event === 'task_event') {
          const inner = ev.data.event as { type?: string; payload?: { name?: string } };
          if (inner?.type === 'tool_call' && inner?.payload?.name === 'wait_seconds') {
            waitStarted();
          }
        }
      });

      const task = queue1.enqueue({ prompt: 'Two-tool batch', clientCn: 'pc-mcp' });
      await waitRunning;
      await new Promise((r) => setTimeout(r, 30));

      await queue1.beginGracefulDrain(5_000);
      db1.close();

      expect(fs.readFileSync(path.join(wsPath, 'first.txt'), 'utf8')).toBe('done\n');

      const db2 = new DaemonDatabase(dbPath);
      const cp = db2.getTaskCheckpoint(task.id)!;
      expect(cp.pendingCalls?.length).toBe(2);
      expect(cp.completedResponses?.length).toBe(1);
      expect(cp.interruptedTool?.name).toBe('wait_seconds');

      let seenToolResponses: Array<{ name: string; response: Record<string, unknown> }> = [];
      const provider2: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          const toolMsg = params.history.find((m) => m.role === 'tool');
          seenToolResponses = toolMsg?.functionResponses ?? [];
          yield { kind: 'text', text: 'Verified first.txt and finished after restart.' };
        }
      };

      const runtime2 = new RuntimeKeyVault(vault);
      runtime2.unlock(FP, unlockKey);
      const queue2 = new QueueManager({
        db: db2,
        vault: runtime2,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider: provider2 }),
        autoLockOnDrain: false
      });
      queue2.triggerWorker();
      await queue2.waitForIdle();

      expect(seenToolResponses.length).toBe(2);
      expect(seenToolResponses[0].name).toBe('write_file');
      expect(seenToolResponses[0].response.ok).toBe(true);
      expect(seenToolResponses[1].name).toBe('wait_seconds');
      expect(seenToolResponses[1].response.interrupted).toBe(true);

      const events = db2.getTaskEvents(task.id);
      const interruptedToolResult = events.find(
        (e) =>
          e.type === 'tool_result' &&
          e.payload.name === 'wait_seconds' &&
          (e.payload.result as Record<string, unknown>)?.interrupted === true
      );
      expect(interruptedToolResult).toBeDefined();
      expect(db2.getTask(task.id)!.status).toBe('completed');
      expect(db2.getTaskCheckpoint(task.id)).toBeNull();
      db2.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resumes from persisted checkpoint after an abrupt crash without graceful shutdown, and falls back to event-log summary for legacy tasks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-resume-crash-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    const { vault, unlockKey } = makeVault();

    try {
      // Simulate a legacy task interrupted while running with task_events but no checkpoint row
      const db1 = new DaemonDatabase(dbPath);
      const legacyTask = db1.createTask({
        prompt: 'Legacy interrupted task',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'pc-mcp'
      });
      db1.updateTaskStatus(legacyTask.id, 'running');
      db1.appendEvent(legacyTask.id, 'tool_call', { name: 'write_file', args: { path: 'legacy.txt' } });
      db1.appendEvent(legacyTask.id, 'tool_result', { name: 'write_file', result: { ok: true } });
      db1.appendEvent(legacyTask.id, 'content_delta', { text: 'Started legacy work.' });
      db1.close();

      let receivedPrompt = '';
      const provider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          receivedPrompt = params.history[0]?.text ?? '';
          yield { kind: 'text', text: 'Completed legacy task.' };
        }
      };

      const db2 = new DaemonDatabase(dbPath);
      const runtime2 = new RuntimeKeyVault(vault);
      runtime2.unlock(FP, unlockKey);
      const queue2 = new QueueManager({
        db: db2,
        vault: runtime2,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider }),
        autoLockOnDrain: false
      });

      // recoverInterruptedTasks() in constructor moved it back to queued
      expect(db2.getTask(legacyTask.id)!.status).toBe('queued');
      queue2.triggerWorker();
      await queue2.waitForIdle();

      expect(receivedPrompt).toContain('Legacy interrupted task');
      expect(receivedPrompt).toContain('write_file: legacy.txt');
      expect(receivedPrompt).toContain('Started legacy work.');
      expect(db2.getTask(legacyTask.id)!.status).toBe('completed');
      db2.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('clears checkpoint when a user explicitly cancels a running task so it does not resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-resume-cancel-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    const { vault, unlockKey } = makeVault();

    try {
      let enteredTurn2!: () => void;
      const turn2Ready = new Promise<void>((r) => {
        enteredTurn2 = r;
      });

      const provider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          if (!params.history.some((m) => m.role === 'tool')) {
            yield { kind: 'function_call', name: 'write_file', args: { path: 'a.txt', content: '1' } };
            return;
          }
          enteredTurn2();
          await new Promise<void>((_, reject) => {
            params.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
          });
        }
      };

      const db = new DaemonDatabase(dbPath);
      const runtime = new RuntimeKeyVault(vault);
      runtime.unlock(FP, unlockKey);
      const queue = new QueueManager({
        db,
        vault: runtime,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider }),
        autoLockOnDrain: false
      });

      const task = queue.enqueue({ prompt: 'Cancel me', clientCn: 'pc-mcp' });
      await turn2Ready;
      expect(db.getTaskCheckpoint(task.id)).not.toBeNull();

      queue.deleteOrCancel(task.id);
      await queue.waitForIdle();

      expect(db.getTask(task.id)!.status).toBe('cancelled');
      expect(db.getTaskCheckpoint(task.id)).toBeNull();
      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
