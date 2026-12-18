import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isProcessAlive } from '../src/agent/jobs.js';
import {
  getTrackedProcessGroups,
  registerChildProcessGroup,
  terminateAllTrackedProcessGroups
} from '../src/agent/process-groups.js';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { runShellCommand } from '../src/agent/shell.js';
import { JobSupervisor } from '../src/agent/supervisor.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const FP = crypto.createHash('sha256').update('lifecycle-test-client').digest('hex');

function makeVault() {
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyLIFECYCLE_TEST_KEY_123456', [
    { label: 'pc-mcp', fingerprint: FP }
  ]);
  return { vault, unlockKey: clientUnlockKeys['pc-mcp'] };
}

describe('Zero-502 Blue-Green lifecycle, worker lease anti-split-brain, scoped drain, and SQLite busy_timeout', () => {
  it('prevents a second instance from overwriting running tasks or executing work while slot 1 holds the worker lease', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-splitbrain-guard-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    fs.mkdirSync(wsPath, { recursive: true });
    const { vault, unlockKey } = makeVault();

    const db1 = new DaemonDatabase(dbPath);
    const db2 = new DaemonDatabase(dbPath);
    try {
      let enteredRun!: () => void;
      const runEntered = new Promise<void>((r) => {
        enteredRun = r;
      });
      let releaseRun!: () => void;
      const runReleased = new Promise<void>((r) => {
        releaseRun = r;
      });

      const provider1: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          enteredRun();
          await Promise.race([
            runReleased,
            new Promise<void>((_, reject) => {
              params.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
            })
          ]);
          yield { kind: 'text', text: 'Completed on slot 1 without interference.' };
        }
      };

      const v1 = new RuntimeKeyVault(vault);
      v1.unlock(FP, unlockKey);
      const q1 = new QueueManager({
        db: db1,
        vault: v1,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider: provider1 }),
        autoLockOnDrain: false,
        instanceId: 'slot-9001',
        slotPort: 9001
      });
      expect(q1.getLifecycleState()).toBe('active');

      const task = q1.enqueue({ prompt: 'Long-running task on slot 1', clientCn: 'pc-mcp' });
      await runEntered;
      expect(db1.getTask(task.id)?.status).toBe('running');
      expect(db1.getTask(task.id)?.ownerId).toBe('slot-9001');

      // Boot slot 2 against the same SQLite database while slot 1 is actively running a task
      let slot2Runs = 0;
      const provider2: ModelProvider = {
        async *streamTurn(): AsyncIterable<StreamChunk> {
          slot2Runs += 1;
          yield { kind: 'text', text: 'Should not run while standby' };
        }
      };
      const v2 = new RuntimeKeyVault(vault);
      v2.unlock(FP, unlockKey);
      const q2 = new QueueManager({
        db: db2,
        vault: v2,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider: provider2 }),
        autoLockOnDrain: false,
        instanceId: 'slot-9002',
        slotPort: 9002
      });

      // Slot 2 automatically enters standby and NEVER overwrites slot 1's running task to queued
      expect(q2.getLifecycleState()).toBe('standby');
      expect(db1.getTask(task.id)?.status).toBe('running');
      expect(db1.getTask(task.id)?.ownerId).toBe('slot-9001');

      // Triggering worker or JobSupervisor on standby slot 2 must be a no-op
      q2.triggerWorker();
      expect(slot2Runs).toBe(0);
      const sup2 = new JobSupervisor({
        db: db2,
        jobs: { inspectJob: () => null, readLogDelta: () => null } as never,
        queue: q2,
        vault: v2
      });
      expect(await sup2.tick()).toBe(0);

      // Even explicit activate(allowIdleTakeover: true) refuses while slot 1 has active running tasks
      const refused = q2.activate({ allowIdleTakeover: true });
      expect(refused.activated).toBe(false);
      expect(refused.reason).toBe('lease_busy');
      expect(db1.getTask(task.id)?.status).toBe('running');

      // Draining standby slot 2 must NOT touch slot 1's running task or lease!
      const drain2 = await q2.beginGracefulDrain(2000);
      expect(drain2.drained).toBe(true);
      expect(drain2.pausedTaskIds).toEqual([]);
      expect(db1.getTask(task.id)?.status).toBe('running');
      expect(db1.getTask(task.id)?.ownerId).toBe('slot-9001');
      expect(db1.getWorkerLease()?.ownerId).toBe('slot-9001');

      // Slot 1 completes its task cleanly
      releaseRun();
      await q1.waitForIdle();
      expect(db1.getTask(task.id)?.status).toBe('completed');
      expect(db1.getTask(task.id)?.ownerId).toBeNull();
      await q1.beginGracefulDrain(2000);
    } finally {
      db1.close();
      db2.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scopes beginGracefulDrain strictly to tasks owned by its own activeWorkers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-scoped-drain-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    fs.mkdirSync(wsPath, { recursive: true });
    const { vault, unlockKey } = makeVault();

    const db = new DaemonDatabase(dbPath);
    try {
      let entered!: () => void;
      const running = new Promise<void>((r) => {
        entered = r;
      });
      const provider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          entered();
          await new Promise<void>((_, reject) => {
            params.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
          });
        }
      };

      const v1 = new RuntimeKeyVault(vault);
      v1.unlock(FP, unlockKey);
      const q1 = new QueueManager({
        db,
        vault: v1,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider }),
        autoLockOnDrain: false,
        instanceId: 'owner-A',
        slotPort: 9001
      });

      const ownTask = q1.enqueue({ prompt: 'Owned by A', clientCn: 'pc-mcp' });
      await running;
      expect(db.getTask(ownTask.id)?.status).toBe('running');
      expect(db.getTask(ownTask.id)?.ownerId).toBe('owner-A');

      // Insert a second running task owned by a different worker instance
      const foreignTask = db.createTask({
        prompt: 'Owned by B',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'pc-mcp'
      });
      db.updateTaskStatus(foreignTask.id, 'running', null, 'owner-B');

      const drain1 = await q1.beginGracefulDrain(3000);
      expect(drain1.drained).toBe(true);
      expect(drain1.pausedTaskIds).toContain(ownTask.id);
      expect(drain1.pausedTaskIds).not.toContain(foreignTask.id);

      // Idempotent second call returns identical cached result
      const drainRepeat = await q1.beginGracefulDrain(3000);
      expect(drainRepeat).toEqual(drain1);

      expect(db.getTask(ownTask.id)?.status).toBe('queued');
      expect(db.getTask(ownTask.id)?.ownerId).toBeNull();
      expect(db.getTask(foreignTask.id)?.status).toBe('running');
      expect(db.getTask(foreignTask.id)?.ownerId).toBe('owner-B');
      expect(db.getWorkerLease()).toBeNull();
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes full zero-502 Blue-Green sequence over /internal/handoff/* and /internal/lifecycle/*', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-bg-lifecycle-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsPath = path.join(tmp, 'workspace');
    fs.mkdirSync(wsPath, { recursive: true });
    const proxySecret = crypto.randomBytes(24).toString('hex');
    const { vault, unlockKey } = makeVault();

    const db1 = new DaemonDatabase(dbPath);
    const db2 = new DaemonDatabase(dbPath);
    let srv1: DaemonServer | null = null;
    let srv2: DaemonServer | null = null;
    try {
      let turn2Entered!: () => void;
      const readyToCutover = new Promise<void>((r) => {
        turn2Entered = r;
      });
      const provider1: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          if (!params.history.some((m) => m.role === 'tool')) {
            yield { kind: 'function_call', name: 'write_file', args: { path: 'bg.txt', content: 'turn1\n' } };
            return;
          }
          turn2Entered();
          await new Promise<void>((_, reject) => {
            params.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
          });
        }
      };
      const provider2: ModelProvider = {
        async *streamTurn(): AsyncIterable<StreamChunk> {
          yield { kind: 'text', text: 'Seamlessly resumed on slot 2 after zero-502 cutover!' };
        }
      };

      const v1 = new RuntimeKeyVault(vault);
      v1.unlock(FP, unlockKey);
      const q1 = new QueueManager({
        db: db1,
        vault: v1,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider: provider1 }),
        autoLockOnDrain: false,
        instanceId: 'bg-slot-1',
        slotPort: 9001
      });
      srv1 = new DaemonServer({
        db: db1,
        vault: v1,
        workspace: new WorkspaceManager(wsPath),
        queue: q1,
        trustedProxySecret: proxySecret
      });
      const { port: p1 } = await srv1.listen(0, '127.0.0.1');

      const task = q1.enqueue({ prompt: 'Zero-502 cutover task', clientCn: 'pc-mcp' });
      await readyToCutover;

      // Step 1: Export RAM Vault handoff from slot 1
      const expRes = await fetch(`http://127.0.0.1:${p1}/internal/handoff/export`, {
        method: 'POST',
        headers: { 'x-proxy-secret': proxySecret }
      });
      expect(expRes.status).toBe(200);
      const expBody = (await expRes.json()) as { unlocked: boolean; envelope: Record<string, unknown> };
      expect(expBody.unlocked).toBe(true);

      // Step 2: Boot slot 2 (auto-standby because slot 1 holds the worker lease)
      const v2 = new RuntimeKeyVault(vault);
      const q2 = new QueueManager({
        db: db2,
        vault: v2,
        runner: new AgentRunner({ workspace: new WorkspaceManager(wsPath), provider: provider2 }),
        autoLockOnDrain: false,
        instanceId: 'bg-slot-2',
        slotPort: 9002
      });
      srv2 = new DaemonServer({
        db: db2,
        vault: v2,
        workspace: new WorkspaceManager(wsPath),
        queue: q2,
        trustedProxySecret: proxySecret
      });
      const { port: p2 } = await srv2.listen(0, '127.0.0.1');

      // Step 3: Health check passes on slot 2 while still in standby
      const h2 = (await (await fetch(`http://127.0.0.1:${p2}/internal/health`)).json()) as Record<string, unknown>;
      expect(h2.status).toBe('ok');
      expect(h2.lifecycleState).toBe('standby');
      expect(h2.workerActive).toBe(false);
      expect(h2.supportsGracefulLifecycle).toBe(true);

      // Unauthorized lifecycle calls are rejected with 403
      expect((await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/status`)).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/drain`, { method: 'POST' })).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/activate`, { method: 'POST' })).status).toBe(403);

      // Step 4: Pre-import vault into standby slot 2 with activate: false (zero vault-locked flash on Nginx flip)
      const impRes = await fetch(`http://127.0.0.1:${p2}/internal/handoff/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify({ envelope: expBody.envelope, activate: false })
      });
      expect(impRes.status).toBe(200);
      const impBody = (await impRes.json()) as { imported: boolean; activated: boolean; lifecycleState: string; vault: { unlocked: boolean } };
      expect(impBody.imported).toBe(true);
      expect(impBody.activated).toBe(false);
      expect(impBody.lifecycleState).toBe('standby');
      expect(impBody.vault.unlocked).toBe(true);
      expect(db1.getTask(task.id)?.status).toBe('running');

      // Activating slot 2 prematurely while slot 1 is still running returns 409
      const earlyAct = await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify({ allowIdleTakeover: true, retryMs: 0 })
      });
      expect(earlyAct.status).toBe(409);

      // Step 5: Drain slot 1 over /internal/lifecycle/drain
      const drainRes = await fetch(`http://127.0.0.1:${p1}/internal/lifecycle/drain`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify({ timeoutMs: 5000 })
      });
      expect(drainRes.status).toBe(200);
      const drainBody = (await drainRes.json()) as { drained: boolean; pausedTaskIds: string[]; lifecycleState: string };
      expect(drainBody.drained).toBe(true);
      expect(drainBody.pausedTaskIds).toContain(task.id);
      expect(drainBody.lifecycleState).toBe('drained');
      expect(db1.getTask(task.id)?.status).toBe('queued');

      // Step 6: Activate slot 2 -> acquires lease & completes checkpointed task!
      const actRes = await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify({ retryMs: 1000 })
      });
      expect(actRes.status).toBe(200);
      const actBody = (await actRes.json()) as { activated: boolean; state: string; vaultUnlocked: boolean };
      expect(actBody.activated).toBe(true);
      expect(actBody.state).toBe('active');
      expect(actBody.vaultUnlocked).toBe(true);

      const statusRes = await fetch(`http://127.0.0.1:${p2}/internal/lifecycle/status`, {
        headers: { 'x-proxy-secret': proxySecret }
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as { state: string; leaseHeldBySelf: boolean };
      expect(statusBody.state).toBe('active');
      expect(statusBody.leaseHeldBySelf).toBe(true);

      await q2.waitForIdle();
      expect(db2.getTask(task.id)?.status).toBe('completed');
      expect(fs.readFileSync(path.join(wsPath, 'bg.txt'), 'utf8')).toBe('turn1\n');
      await q2.beginGracefulDrain(2000);
    } finally {
      await srv1?.close();
      await srv2?.close();
      db1.close();
      db2.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reclaims expired or dead-PID worker leases automatically', () => {
    const db = new DaemonDatabase(':memory:');
    try {
      // Dead PID lease is immediately reclaimable
      const acqDead = db.tryAcquireWorkerLease({
        ownerId: 'dead-slot',
        pid: 999_999_123,
        slotPort: 9001,
        ttlMs: 60_000
      });
      expect(acqDead.acquired).toBe(true);

      const reclaimDead = db.tryAcquireWorkerLease({
        ownerId: 'live-slot',
        pid: process.pid,
        slotPort: 9002,
        ttlMs: 60_000
      });
      expect(reclaimDead.acquired).toBe(true);
      expect(reclaimDead.lease?.ownerId).toBe('live-slot');

      // Expired lease is reclaimable even when PID matches current process
      const now = Date.now();
      expect(db.renewWorkerLease('live-slot', 1000, 'queue_worker', now - 10_000)).toBe(true);
      const reclaimExpired = db.tryAcquireWorkerLease({
        ownerId: 'fresh-slot',
        pid: process.pid,
        slotPort: 9001,
        ttlMs: 30_000,
        nowMs: now
      });
      expect(reclaimExpired.acquired).toBe(true);
      expect(reclaimExpired.lease?.ownerId).toBe('fresh-slot');

      // Scoped recoverInterruptedTasks(onlyOwnerId) only resets matching owner
      const t1 = db.createTask({ prompt: 't1', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'c' });
      const t2 = db.createTask({ prompt: 't2', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'c' });
      db.updateTaskStatus(t1.id, 'running', null, 'owner-x');
      db.updateTaskStatus(t2.id, 'running', null, 'owner-y');
      expect(db.recoverInterruptedTasks({ onlyOwnerId: 'owner-x' })).toBe(1);
      expect(db.getTask(t1.id)?.status).toBe('queued');
      expect(db.getTask(t2.id)?.status).toBe('running');
    } finally {
      db.close();
    }
  });

  it('reaps SIGTERM-ignoring grandchild processes in spawned shell process groups without hanging', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-pgrp-reap-'));
    const pidFile = path.join(tmp, 'grandchild.pid');
    try {
      const controller = new AbortController();
      const cmdPromise = runShellCommand({
        command: `node -e 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);' </dev/null >/dev/null 2>&1 & wait`,
        cwd: tmp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        timeoutMs: 15_000,
        signal: controller.signal
      });

      let grandchildPid = 0;
      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(pidFile)) {
          grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (grandchildPid > 0) break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isProcessAlive(grandchildPid)).toBe(true);

      const abortStarted = Date.now();
      controller.abort();
      const res = await cmdPromise;
      const elapsedMs = Date.now() - abortStarted;

      expect(res.ok).toBe(false);
      expect(elapsedMs).toBeLessThan(4000);
      await new Promise((r) => setTimeout(r, 150));
      expect(isProcessAlive(grandchildPid)).toBe(false);

      // Direct process-group registry cleanup test
      const orphan = spawn('node', ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000);'], {
        detached: process.platform !== 'win32',
        stdio: 'ignore'
      });
      registerChildProcessGroup(orphan.pid);
      expect(getTrackedProcessGroups()).toContain(orphan.pid);
      const count = await terminateAllTrackedProcessGroups(150);
      expect(count).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 100));
      expect(isProcessAlive(orphan.pid!)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('configures SQLite busy_timeout and survives concurrent write lock contention without SQLITE_BUSY', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-sqlite-busy-'));
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const lockFlag = path.join(tmp, 'locked.flag');
    const db = new DaemonDatabase(dbPath, { busyTimeoutMs: 5000 });
    try {
      expect(db.getBusyTimeoutMs()).toBe(5000);
      expect(db.verifySchema().ok).toBe(true);

      // Spawn a separate OS process that acquires a SQLite BEGIN IMMEDIATE write lock for 350ms
      const locker = spawn(
        process.execPath,
        [
          '-e',
          `
            const fs = require('node:fs');
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(process.argv[1]);
            db.exec('PRAGMA busy_timeout = 5000');
            db.exec('BEGIN IMMEDIATE');
            db.prepare('INSERT OR REPLACE INTO daemon_settings (key, value, updated_at) VALUES (?, ?, ?)').run('lock_holder', 'active', new Date().toISOString());
            fs.writeFileSync(process.argv[2], 'locked');
            const end = Date.now() + 350;
            while (Date.now() < end) {}
            db.exec('COMMIT');
            db.close();
          `,
          dbPath,
          lockFlag
        ],
        { stdio: 'ignore' }
      );

      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(lockFlag)) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(lockFlag)).toBe(true);

      // Concurrent write while external process holds BEGIN IMMEDIATE must wait via busy_timeout and succeed!
      const started = Date.now();
      const created = db.createTask({
        prompt: 'Write during lock contention',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'pc-mcp'
      });
      const waitedMs = Date.now() - started;

      expect(created.id).toMatch(/^tsk_/);
      expect(waitedMs).toBeGreaterThanOrEqual(100);
      expect(db.getSetting('lock_holder')).toBe('active');
      await new Promise<void>((resolve) => locker.once('exit', () => resolve()));
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
