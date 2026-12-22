import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { BackgroundJobManager } from '../src/agent/jobs.js';
import { AgentRunner, executeWorkspaceTool, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { buildSupervisorCheckInPrompt, formatHumanDuration, JobSupervisor, resolveSupervisorWatchModel } from '../src/agent/supervisor.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { CompletionPush } from '../src/push.js';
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Long-running background jobs & autonomous JobSupervisor', () => {
  it('formats durations across seconds, minutes, hours, and multi-day spans', () => {
    expect(formatHumanDuration(0)).toBe('0s');
    expect(formatHumanDuration(42)).toBe('42s');
    expect(formatHumanDuration(60)).toBe('1m');
    expect(formatHumanDuration(125)).toBe('2m 5s');
    expect(formatHumanDuration(3600)).toBe('1h');
    expect(formatHumanDuration(5400)).toBe('1h 30m');
    expect(formatHumanDuration(86400)).toBe('1d');
    expect(formatHumanDuration(604800)).toBe('7d');
    expect(formatHumanDuration(90000)).toBe('1d 1h');
  });

  it('persists exit.code across daemon restarts and reports incremental log deltas & telemetry', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-jobs-telemetry-'));
    const jobs = new BackgroundJobManager(tmp);
    try {
      const job = jobs.startJob({
        command: 'echo "step 1"; echo "step 2"; exit 7',
        cwd: tmp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        label: 'failing build'
      });

      await waitFor(() => {
        const info = jobs.inspectJob(job.id);
        return info !== null && !info.alive;
      });

      // Simulate daemon restart where meta.json had status='running' and exitCode=null
      const metaPath = path.join(tmp, job.id, 'meta.json');
      const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      rawMeta.status = 'running';
      rawMeta.exitCode = null;
      rawMeta.endedAt = null;
      fs.writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2));

      const recovered = jobs.inspectJob(job.id, 40);
      expect(recovered).not.toBeNull();
      expect(recovered?.status).toBe('exited');
      expect(recovered?.exitCode).toBe(7);
      expect(recovered?.logBytes).toBeGreaterThan(0);
      expect(recovered?.lastOutputAt).not.toBeNull();
      expect(recovered?.tail).toContain('step 2');

      const d1 = jobs.readLogDelta(job.id, 0);
      expect(d1?.deltaBytes).toBe(recovered?.logBytes);
      expect(d1?.deltaText).toContain('step 1');
      expect(d1?.truncated).toBe(false);

      const d2 = jobs.readLogDelta(job.id, recovered!.logBytes);
      expect(d2?.deltaBytes).toBe(0);
      expect(d2?.deltaText).toBe('');

      // Check truncation when delta exceeds maxBytes
      const logPath = path.join(tmp, job.id, 'output.log');
      fs.appendFileSync(logPath, 'X'.repeat(800));
      const d3 = jobs.readLogDelta(job.id, 0, 256);
      expect(d3?.truncated).toBe(true);
      expect(d3?.deltaText.length).toBe(256);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports job_watches DB CRUD, agent tools, vault keep-alive, scheduled check-in, error recovery restart, stall wake, and completion', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-supervisor-e2e-'));
    const ws = new WorkspaceManager(tmp);
    const jobs = new BackgroundJobManager(path.join(tmp, 'jobs'));
    const db = new DaemonDatabase(':memory:');
    const fp = 'b'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-test-key', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    const prj = db.createProject({ name: 'trainer', directory: '' });
    const ses = db.createSession({ projectId: prj.id, title: '7-day training run' });

    const seenPrompts: string[] = [];
    let scriptStep = 0;

    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        const lastUser = [...params.history].reverse().find((m) => m.role === 'user');
        const userText = lastUser?.text ?? '';
        const hasToolResp = params.history[params.history.length - 1]?.role === 'tool';

        if (!hasToolResp) {
          seenPrompts.push(userText);
          scriptStep += 1;

          // Step 1: Scheduled check-in -> adjust interval to 3600s & update handoffNote
          if (userText.includes('[Autonomous Long-Running Job Check-In: scheduled]')) {
            const watchId = /Watch ID:\s*(wat_[a-f0-9]+)/.exec(userText)?.[1] ?? '';
            yield {
              kind: 'function_call',
              name: 'update_job_watch',
              args: {
                watchId,
                nextCheckSeconds: 3600,
                handoffNote: 'Epoch 2/100 healthy, loss=1.35, checking every 1h'
              }
            };
            return;
          }

          // Step 2: Error pattern detected -> stop broken job, start fresh job, update watch with incrementRestart=true
          if (userText.includes('[Autonomous Long-Running Job Check-In: error_pattern]')) {
            const watchId = /Watch ID:\s*(wat_[a-f0-9]+)/.exec(userText)?.[1] ?? '';
            const jobId = /Job ID:\s*(job_[a-f0-9]+)/.exec(userText)?.[1] ?? '';
            yield { kind: 'function_call', name: 'stop_background_job', args: { jobId } };
            yield {
              kind: 'function_call',
              name: 'start_background_job',
              args: { command: 'echo "restarted healthy"; sleep 30', label: 'training v2' }
            };
            return;
          }

          // Step 3: Process failed/exited -> close out watch
          if (userText.includes('[Autonomous Long-Running Job Check-In: process_stopped]') ||
              userText.includes('[Autonomous Long-Running Job Check-In: process_exited]')) {
            const watchId = /Watch ID:\s*(wat_[a-f0-9]+)/.exec(userText)?.[1] ?? '';
            yield {
              kind: 'function_call',
              name: 'complete_job_watch',
              args: { watchId, status: 'completed', handoffNote: 'Verified final artifact' }
            };
            return;
          }

          yield { kind: 'text', text: `Check-in handled (${scriptStep})` };
          return;
        }

        // After tool response on error recovery, bind the newly started job to the watch
        const lastTool = params.history[params.history.length - 1];
        const startedResp = lastTool?.functionResponses?.find((r) => r.name === 'start_background_job');
        if (startedResp && (startedResp.response.ok as boolean)) {
          const newJobId = (startedResp.response.job as { id: string }).id;
          const prompt0 = seenPrompts[seenPrompts.length - 1] ?? '';
          const watchId = /Watch ID:\s*(wat_[a-f0-9]+)/.exec(prompt0)?.[1] ?? '';
          yield {
            kind: 'function_call',
            name: 'update_job_watch',
            args: {
              watchId,
              jobId: newJobId,
              incrementRestart: true,
              nextCheckSeconds: 120,
              handoffNote: 'Recovered from FATAL OOM by restarting with lower batch size'
            }
          };
          return;
        }

        yield { kind: 'text', text: 'Updated user with progress and next check-in schedule.' };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: true });
    const supervisor = new JobSupervisor({ db, jobs, queue, vault, tickMs: 1000 });

    let runningJobId = '';
    let restartedJobId = '';

    try {
      // Launch a long-running background job via agent tool
      const started = await executeWorkspaceTool(
        ws,
        'start_background_job',
        { command: 'echo "epoch 1 ok"; sleep 30', label: '7-day training' },
        undefined,
        { jobs }
      );
      expect(started.ok).toBe(true);
      runningJobId = (started.job as { id: string }).id;
      await waitFor(() => (jobs.inspectJob(runningJobId)?.logBytes ?? 0) > 0);

      // Schedule autonomous watch via agent tool
      const scheduled = await executeWorkspaceTool(
        ws,
        'schedule_job_watch',
        {
          jobId: runningJobId,
          goal: 'Train model for 7 days until convergence',
          nextCheckSeconds: 60,
          stallThresholdSeconds: 600,
          handoffNote: 'Just started epoch 1',
          maxRestarts: 3
        },
        undefined,
        {
          jobs,
          db,
          sessionId: ses.id,
          model: 'gemini-4-neon',
          thinkingBudget: 2048,
          clientCn: 'dev',
          notifyFingerprint: fp
        }
      );
      expect(scheduled.ok).toBe(true);
      const watchId = (scheduled.watch as { id: string }).id;
      expect(db.countActiveJobWatches()).toBe(1);

      // List watches via agent tool
      const listed = await executeWorkspaceTool(ws, 'list_job_watches', { status: 'active' }, undefined, { jobs, db });
      expect(listed.ok).toBe(true);
      expect((listed.watches as unknown[]).length).toBe(1);

      // Before nextCheckAt and healthy: tick() should NOT wake
      expect(await supervisor.tick(Date.now())).toBe(0);

      // Advance clock past nextCheckAt -> scheduled wake!
      const futureMs = Date.now() + 120_000;
      expect(await supervisor.tick(futureMs)).toBe(1);
      await queue.waitForIdle();

      // Vault MUST remain unlocked because an active job_watch still exists (even with autoLockOnDrain=true!)
      expect(vault.isUnlocked()).toBe(true);

      const afterScheduled = db.getJobWatch(watchId)!;
      expect(afterScheduled.checkIntervalSec).toBe(3600);
      expect(afterScheduled.handoffNote).toContain('Epoch 2/100');
      expect(afterScheduled.checkCount).toBe(1);

      // Inject fatal error into job log -> supervisor should wake IMMEDIATELY before next 1h check!
      fs.appendFileSync(path.join(tmp, 'jobs', runningJobId, 'output.log'), '\nFATAL: CUDA out of memory\n');
      expect(await supervisor.tick(Date.now())).toBe(1);
      await queue.waitForIdle();

      const afterRecovery = db.getJobWatch(watchId)!;
      expect(afterRecovery.restartCount).toBe(1);
      expect(afterRecovery.jobId).not.toBe(runningJobId);
      restartedJobId = afterRecovery.jobId;
      expect(jobs.inspectJob(runningJobId)?.status).toBe('stopped');
      expect(jobs.inspectJob(restartedJobId)?.alive).toBe(true);
      expect(afterRecovery.handoffNote).toContain('Recovered from FATAL OOM');

      // Test stall detection prompt builder & stall wake
      const stallPrompt = buildSupervisorCheckInPrompt({
        watch: afterRecovery,
        reason: 'stalled',
        detail: 'No new output for 30m',
        job: jobs.inspectJob(restartedJobId),
        delta: null
      });
      expect(stallPrompt).toContain('[Autonomous Long-Running Job Check-In: stalled]');

      // Stop the restarted job -> supervisor wakes on process_stopped -> agent calls complete_job_watch!
      await jobs.stopJob(restartedJobId);
      expect(await supervisor.tick(Date.now())).toBe(1);
      await queue.waitForIdle();

      const finished = db.getJobWatch(watchId)!;
      expect(finished.status).toBe('completed');
      expect(db.countActiveJobWatches()).toBe(0);
      // Now that zero watches and zero tasks remain, autoLockOnDrain locks the vault!
      expect(vault.isUnlocked()).toBe(false);
    } finally {
      supervisor.stop();
      if (runningJobId) await jobs.stopJob(runningJobId);
      if (restartedJobId) await jobs.stopJob(restartedJobId);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serves /api/jobs, /api/job-watches, MCP job_watch_* tools, and check-in Web Push payloads', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-supervisor-api-'));
    const ws = new WorkspaceManager(tmp);
    const jobs = new BackgroundJobManager(path.join(tmp, 'jobs'));
    const db = new DaemonDatabase(':memory:');
    const fp = 'c'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('api-key-test', [
      { label: 'phone', fingerprint: fp }
    ]);
    const unlockKey = clientUnlockKeys.phone;
    const vault = new RuntimeKeyVault(vaultFile);

    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        yield { kind: 'text', text: 'Manual check-in complete.' };
      }
    };
    const runner = new AgentRunner({ workspace: ws, provider, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: false });
    const supervisor = new JobSupervisor({ db, jobs, queue, vault, tickMs: 1000 });
    const proxySecret = 'job-watch-secret';
    const server = new DaemonServer({
      db,
      vault,
      workspace: ws,
      queue,
      jobs,
      supervisor,
      trustedProxySecret: proxySecret
    });

    let jobId = '';
    try {
      const bound = await server.listen(0, '127.0.0.1');
      const headers = {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': fp,
        'x-client-cert-cn': 'phone',
        'x-client-unlock-key': unlockKey
      };

      const job = jobs.startJob({
        command: 'echo "boot ok"; sleep 30',
        cwd: tmp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        label: 'benchmark run'
      });
      jobId = job.id;
      const watch = db.createJobWatch({
        jobId,
        model: 'gemini-4-neon',
        label: 'benchmark run',
        goal: 'Run 48h benchmark',
        checkIntervalSec: 600,
        notifyFingerprint: fp
      });

      const statusRes = await httpJson(bound.port, 'GET', '/api/status', headers);
      expect(statusRes.status).toBe(200);
      expect(statusRes.json.activeJobWatches).toBe(1);

      const jobsRes = await httpJson(bound.port, 'GET', '/api/jobs', headers);
      expect(jobsRes.status).toBe(200);
      expect((jobsRes.json.jobs as unknown[]).length).toBe(1);

      const jobDetail = await httpJson(bound.port, 'GET', `/api/jobs/${jobId}?tailLines=20`, headers);
      expect(jobDetail.status).toBe(200);
      expect((jobDetail.json.job as { id: string }).id).toBe(jobId);

      const watchesRes = await httpJson(bound.port, 'GET', '/api/job-watches?status=all', headers);
      expect(watchesRes.status).toBe(200);
      expect(watchesRes.json.activeCount).toBe(1);

      // Trigger manual check-now via REST (also unlocks vault using unlockKey header)
      const checkRes = await httpJson(bound.port, 'POST', `/api/job-watches/${watch.id}/check-now`, headers);
      expect(checkRes.status).toBe(200);
      expect(typeof checkRes.json.taskId).toBe('string');
      await queue.waitForIdle();

      // Verify CompletionPush annotates check-in task with kind='job_checkin' and wakeReason='manual'
      const send = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
      const push = new CompletionPush(db, vault, tmp, 'https://milo.example', send);
      const keys = { p256dh: webpush.generateVAPIDKeys().publicKey, auth: crypto.randomBytes(16).toString('base64url') };
      push.subscribe(fp, { endpoint: 'https://web.push.apple.com/test', keys });
      push.notify(String(checkRes.json.taskId), 'completed');
      await push.drain();
      expect(send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(send.mock.calls[0][1])).toMatchObject({
        status: 'completed',
        kind: 'job_checkin',
        wakeReason: 'manual'
      });

      // Pause & resume via PATCH
      const patchRes = await httpJson(bound.port, 'PATCH', `/api/job-watches/${watch.id}`, headers, {
        status: 'paused',
        checkIntervalSec: 1800
      });
      expect(patchRes.status).toBe(200);
      expect((patchRes.json.watch as { status: string }).status).toBe('paused');

      // MCP tools
      const mcpList = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'job_watches_list', arguments: { status: 'all' } }
      });
      expect(mcpList.status).toBe(200);

      const mcpUpd = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'job_watch_update', arguments: { watchId: watch.id, status: 'active' } }
      });
      expect(mcpUpd.status).toBe(200);

      const mcpCheck = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'job_watch_check_now', arguments: { watchId: watch.id } }
      });
      expect(mcpCheck.status).toBe(200);
      await queue.waitForIdle();

      // Stop job via REST & delete watch
      const stopRes = await httpJson(bound.port, 'POST', `/api/jobs/${jobId}/stop`, headers);
      expect(stopRes.status).toBe(200);
      expect((stopRes.json.job as { status: string }).status).toBe('stopped');

      const delRes = await httpJson(bound.port, 'DELETE', `/api/job-watches/${watch.id}`, headers);
      expect(delRes.status).toBe(200);
      expect(delRes.json.activeCount).toBe(0);

      // Error handling when MCP has no supervisor/db
      const bareMcp = new McpHandler({ queue, workspace: ws, vault });
      const errResp = await bareMcp.handle(
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'job_watch_check_now', arguments: { watchId: 'wat_1' } } },
        { clientCn: 'cli', fingerprint: fp }
      );
      expect((errResp?.result as { isError: boolean }).isError).toBe(true);
    } finally {
      if (jobId) await jobs.stopJob(jobId);
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prevents tight spin-loop re-wakes on exited jobs until nextCheckAt and resets wake reason on job replacement', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-job-backoff-'));
    const ws = new WorkspaceManager(path.join(tmp, 'ws'));
    const jobs = new BackgroundJobManager(path.join(tmp, 'ws'), path.join(tmp, 'jobs'));
    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const fp = 'bb'.repeat(32);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('gemini-test-key', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys.dev);

    const wokePrompts: string[] = [];
    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        wokePrompts.push(JSON.stringify(params.contents));
        // Deliberately forget to call complete_job_watch to simulate an interrupted/incomplete turn
        yield { kind: 'text', text: 'Noted.' };
      }
    };
    const runner = new AgentRunner({ workspace: ws, provider, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: false });
    const supervisor = new JobSupervisor({ db, jobs, queue, vault, tickMs: 500 });

    let replacementJobId = '';
    try {
      const finished = jobs.startJob({ command: 'echo quick && exit 0', label: 'quick-exit' });
      for (let i = 0; i < 40; i++) {
        if (!jobs.inspectJob(finished.id)?.alive) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const watch = db.createJobWatch({
        jobId: finished.id,
        model: 'gemini-4-neon',
        label: 'quick-exit',
        goal: 'Finish quickly',
        checkIntervalSec: 600
      });

      // First tick wakes immediately for process_exited
      const firstWake = await supervisor.tick(Date.now());
      expect(firstWake).toBe(1);
      await queue.waitForIdle();

      // Immediate second tick must NOT spin-loop even though job is still dead and watch wasn't completed
      const secondWake = await supervisor.tick(Date.now() + 5_000);
      expect(secondWake).toBe(0);
      expect(wokePrompts.length).toBe(1);

      // Replacing jobId via update_job_watch resets lastWakeReason so a new job failing wakes immediately
      const secondJob = jobs.startJob({ command: 'echo boom && exit 1', label: 'retry-job' });
      replacementJobId = secondJob.id;
      for (let i = 0; i < 40; i++) {
        if (!jobs.inspectJob(secondJob.id)?.alive) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const updRes = await executeWorkspaceTool(
        ws,
        'update_job_watch',
        { watchId: watch.id, jobId: secondJob.id, incrementRestart: true, nextCheckSeconds: 600 },
        undefined,
        { db, jobs }
      ) as { ok: boolean };
      expect(updRes.ok).toBe(true);
      expect(db.getJobWatch(watch.id)?.lastWakeReason).toBeNull();
      const thirdWake = await supervisor.tick(Date.now() + 10_000);
      expect(thirdWake).toBe(1);
      await queue.waitForIdle();
    } finally {
      supervisor.stop();
      if (replacementJobId) await jobs.stopJob(replacementJobId);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('auto-routes legacy gemini-* job watches to agy:* when Gemini API key is absent and exposes MCP job/watch tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-agy-watch-'));
    const fakeAgy = path.join(tmp, 'agy');
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-watch', status: 'SUCCESS', response: 'AGY supervisor check-in OK' } }));
`,
      { mode: 0o755 }
    );
    vi.stubEnv('MILO_AGY_BIN', fakeAgy);

    const fp = 'c'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('', [{ label: 'pc-mcp', fingerprint: fp }]);
    const vault = new RuntimeKeyVault(vaultFile);
    vault.unlock(fp, clientUnlockKeys['pc-mcp']);

    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const ws = new WorkspaceManager(path.join(tmp, 'ws'));
    const jobs = new BackgroundJobManager(tmp);
    const runner = new AgentRunner({ workspace: ws, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: false });
    const supervisor = new JobSupervisor({ db, jobs, queue, vault });
    const mcp = new McpHandler({ queue, workspace: ws, vault, db, jobs, supervisor });

    let startedJobId = '';
    try {
      expect(
        resolveSupervisorWatchModel('gemini-4-neon', { geminiConfigured: false, codexConfigured: false, providerKeyNames: [] })
      ).toBe('agy:gemini-4-neon');

      const auth = {
        clientCn: 'internal-agent',
        fingerprint: fp,
        internalAgent: true,
        defaultModel: 'agy:gemini-4-neon',
        defaultEffort: 'high'
      };

      // Internal agent starts a background job and attaches a watch via MCP
      const startRes = await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'background_job_start', arguments: { command: 'echo poller-ok && sleep 30', label: 'store-poller' } }
        },
        auth
      );
      const startPayload = JSON.parse((startRes.result as { content: Array<{ text: string }> }).content[0].text) as {
        ok: boolean;
        job: { id: string };
      };
      expect(startPayload.ok).toBe(true);
      startedJobId = startPayload.job.id;

      // Create a legacy gemini-4-neon watch directly (simulating pre-migration watch in SQLite)
      const legacyWatch = db.createJobWatch({
        jobId: startedJobId,
        model: 'gemini-4-neon',
        label: 'legacy-store-watch',
        goal: 'Track Store certification',
        checkIntervalSec: 300
      });

      // Supervisor wakes it using agy:gemini-4-neon (not direct Gemini API) and persists the migrated model
      const woke = await supervisor.tick(Date.now() + 400_000);
      expect(woke).toBe(1);
      await queue.waitForIdle();

      const migrated = db.getJobWatch(legacyWatch.id);
      expect(migrated?.model).toBe('agy:gemini-4-neon');
      const latestTask = db.listTasks(5)[0];
      expect(latestTask?.model).toBe('agy:gemini-4-neon');
      expect(latestTask?.status).toBe('completed');

      // Internal agent updates watch handoffNote, model, and inspects/stops job via MCP
      const updRes = await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'job_watch_update',
            arguments: {
              watchId: legacyWatch.id,
              model: 'agy:gemini-4-neon',
              handoffNote: 'Migrated to AGY CLI',
              checkIntervalSec: 600
            }
          }
        },
        auth
      );
      const updPayload = JSON.parse((updRes.result as { content: Array<{ text: string }> }).content[0].text) as {
        watch: { model: string; handoffNote: string; checkIntervalSec: number };
      };
      expect(updPayload.watch.model).toBe('agy:gemini-4-neon');
      expect(updPayload.watch.handoffNote).toBe('Migrated to AGY CLI');
      expect(updPayload.watch.checkIntervalSec).toBe(600);

      const stopRes = await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'background_job_stop', arguments: { jobId: startedJobId } }
        },
        auth
      );
      const stopPayload = JSON.parse((stopRes.result as { content: Array<{ text: string }> }).content[0].text) as {
        ok: boolean;
        job: { alive: boolean };
      };
      expect(stopPayload.ok).toBe(true);
      expect(stopPayload.job.alive).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      supervisor.stop();
      if (startedJobId) await jobs.stopJob(startedJobId);
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
