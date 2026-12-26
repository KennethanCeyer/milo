import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobManager } from '../src/agent/jobs.js';
import { modelRequiresUnlockedVault } from '../src/agent/providers.js';
import { AgentRunner, executeWorkspaceTool, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { JobSupervisor } from '../src/agent/supervisor.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const tempDirs: string[] = [];

function mkTempDir(prefix = 'milo-fix-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mkFakeAgy(dir: string, logFile?: string): string {
  const bin = path.join(dir, 'fake-agy');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-4-neon-high\\tGemini Neon (High)');
  process.exit(0);
}
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
${logFile ? `fs.appendFileSync(${JSON.stringify(logFile)}, prompt.split('\\n')[0] + '\\n');` : ''}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'AGY ok: ' + prompt.slice(0, 40) } }));
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Bug 1: BackgroundJobManager cwd validation, absolute workspace paths, and spawn error safety', () => {
  it('validates cwd before creating job directories or spawning, and catches spawn ENOENT without crashing', async () => {
    const tmp = mkTempDir('milo-job-cwd-');
    const jobsDir = path.join(tmp, 'jobs');
    const jobs = new BackgroundJobManager(jobsDir);

    // Non-existent cwd throws cleanly and creates zero job directories
    expect(() =>
      jobs.startJob({ command: 'echo hi', cwd: path.join(tmp, 'missing-dir'), env: {} })
    ).toThrow(/Working directory does not exist/);
    expect(fs.readdirSync(jobsDir)).toEqual([]);

    // File path instead of directory throws cleanly
    const notDir = path.join(tmp, 'file.txt');
    fs.writeFileSync(notDir, 'hello');
    expect(() =>
      jobs.startJob({ command: 'echo hi', cwd: notDir, env: {} })
    ).toThrow(/Working directory is not a directory/);
    expect(fs.readdirSync(jobsDir)).toEqual([]);

    // Empty cwd throws cleanly
    expect(() =>
      jobs.startJob({ command: 'echo hi', cwd: '   ', env: {} })
    ).toThrow(/Working directory cannot be empty/);

    // Invalid shell binary triggers async spawn ENOENT; error listener prevents uncaughtException
    const badShellJobs = new BackgroundJobManager(jobsDir, { shellPath: path.join(tmp, 'no-such-shell') });
    let uncaught: Error | null = null;
    const onUncaught = (err: Error) => { uncaught = err; };
    process.once('uncaughtException', onUncaught);
    try {
      expect(() =>
        badShellJobs.startJob({ command: 'echo hi', cwd: tmp, env: {} })
      ).toThrow(/Failed to start background job process/);
      // Give Node event loop a tick for async ENOENT error event to fire safely
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toBeNull();
      expect(fs.readdirSync(jobsDir)).toEqual([]);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  it('allows absolute workspace-internal cwd in MCP background_job_start and tool start_background_job without duplicating rootDir', async () => {
    const tmp = mkTempDir('milo-job-abs-');
    const ws = new WorkspaceManager(path.join(tmp, 'workspace'));
    ws.makeDirectory('repos/demo');
    const absRepo = path.join(ws.rootDir, 'repos', 'demo');
    const jobs = new BackgroundJobManager(path.join(tmp, 'jobs'));
    const db = new DaemonDatabase(':memory:');
    const fp = 'a'.repeat(64);
    const { vault: vaultFile } = createEncryptedVault('gemini-key', [{ label: 'dev', fingerprint: fp }]);
    const vault = new RuntimeKeyVault(vaultFile);
    const runner = new AgentRunner({ workspace: ws, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: false });
    const mcp = new McpHandler({ queue, workspace: ws, vault, db, jobs });

    const jobIds: string[] = [];
    try {
      // MCP background_job_start with absolute workspace path
      const mcpRes = await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'background_job_start',
            arguments: { command: 'pwd', cwd: absRepo, label: 'abs-mcp-job' }
          }
        },
        { clientCn: 'agent', fingerprint: fp, internalAgent: true }
      );
      const mcpResult = mcpRes?.result as { isError: boolean; content: Array<{ text: string }> };
      expect(mcpResult.isError).toBe(false);
      const parsed = JSON.parse(mcpResult.content[0].text) as { ok: boolean; job: { id: string; cwd: string } };
      expect(parsed.ok).toBe(true);
      expect(parsed.job.cwd).toBe(absRepo);
      jobIds.push(parsed.job.id);

      // MCP background_job_start with non-existent subdirectory returns isError cleanly (no crash)
      const mcpBad = await mcp.handle(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'background_job_start',
            arguments: { command: 'pwd', cwd: path.join(ws.rootDir, 'repos', 'does-not-exist') }
          }
        },
        { clientCn: 'agent', fingerprint: fp, internalAgent: true }
      );
      const badResult = mcpBad?.result as { isError: boolean; content: Array<{ text: string }> };
      expect(badResult.isError).toBe(true);
      expect(badResult.content[0].text).toMatch(/Working directory does not exist/);

      // Tool dispatcher start_background_job with absolute workspace path
      const toolRes = await executeWorkspaceTool(
        ws,
        'start_background_job',
        { command: 'pwd', cwd: absRepo, label: 'abs-tool-job' },
        undefined,
        { jobs }
      );
      expect(toolRes.ok).toBe(true);
      expect((toolRes.job as { cwd: string }).cwd).toBe(absRepo);
      jobIds.push((toolRes.job as { id: string }).id);
    } finally {
      for (const id of jobIds) await jobs.stopJob(id);
      db.close();
    }
  });
});

describe('Bug 2: Vault-independent tasks (agy:*) run while RAM Vault is locked without breaking vault-backed security', () => {
  it('classifies model vault requirements accurately', () => {
    expect(modelRequiresUnlockedVault('agy')).toBe(false);
    expect(modelRequiresUnlockedVault('agy:gemini-4-neon')).toBe(false);
    expect(modelRequiresUnlockedVault('gemini-4-neon')).toBe(true);
    expect(modelRequiresUnlockedVault('codex')).toBe(true);
    expect(modelRequiresUnlockedVault('codex:gpt-6.3-astra')).toBe(true);
    expect(modelRequiresUnlockedVault('claude:claude-sonnet-4-6')).toBe(true);
    expect(modelRequiresUnlockedVault('opencode:anthropic/claude-sonnet-4-5')).toBe(true);
    expect(modelRequiresUnlockedVault('aider:claude-sonnet-4-5')).toBe(true);
  });

  it('executes agy:* tasks across sessions while vault is locked, preserves intra-session FIFO, and resumes vault-backed tasks after unlock', async () => {
    const tmp = mkTempDir('milo-locked-queue-');
    const logFile = path.join(tmp, 'agy-runs.log');
    const fakeAgy = mkFakeAgy(tmp, logFile);
    vi.stubEnv('MILO_AGY_BIN', fakeAgy);

    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const ws = new WorkspaceManager(path.join(tmp, 'ws'));
    const fp = crypto.createHash('sha256').update('locked-queue-client').digest('hex');
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('test-gemini-key-123456', [
      { label: 'dev', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    expect(vault.isUnlocked()).toBe(false);

    const geminiRuns: string[] = [];
    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        const prompt = params.history[0]?.text ?? '';
        geminiRuns.push(prompt);
        yield { kind: 'text', text: `Gemini ok: ${prompt}` };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: true, maxConcurrentSessions: 4 });

    try {
      const sesBlocked = db.createSession({ title: 'Blocked session' });
      const sesAgy = db.createSession({ title: 'AGY session' });

      // Session 1 has a vault-backed task first, then an agy task behind it (must preserve FIFO!)
      const tGemini = queue.enqueue({ prompt: 'Gemini task 1', sessionId: sesBlocked.id, model: 'gemini-4-neon', clientCn: 'dev' });
      const tAgyBehind = queue.enqueue({ prompt: 'AGY behind Gemini', sessionId: sesBlocked.id, model: 'agy:gemini-4-neon', clientCn: 'dev' });

      // Session 2 has two consecutive agy tasks (both must drain cleanly while vault is locked!)
      const tAgy1 = queue.enqueue({ prompt: 'AGY task 1', sessionId: sesAgy.id, model: 'agy:gemini-4-neon', clientCn: 'dev' });
      const tAgy2 = queue.enqueue({ prompt: 'AGY task 2', sessionId: sesAgy.id, model: 'agy:gemini-4-neon', clientCn: 'dev' });

      // Also verify getSoonestRetryAt(true) ignores vault-backed retries so retryTimer never spin-loops
      db.scheduleTaskRetry(tGemini.id, new Date(Date.now() - 5_000).toISOString(), 'transient');
      expect(db.getSoonestRetryAt(true)).toBeNull();
      expect(db.getSoonestRetryAt(false)).not.toBeNull();
      db.clearTaskRetryBackoff(tGemini.id);

      await queue.waitForIdle();

      expect(vault.isUnlocked()).toBe(false);
      expect(db.getTask(tAgy1.id)?.status).toBe('completed');
      expect(db.getTask(tAgy2.id)?.status).toBe('completed');
      // Vault-backed task and the agy task queued behind it in the SAME session stay queued
      expect(db.getTask(tGemini.id)?.status).toBe('queued');
      expect(db.getTask(tAgyBehind.id)?.status).toBe('queued');
      expect(geminiRuns).toEqual([]);

      // Unlock vault and trigger worker -> Session 1 now drains in exact FIFO order (Gemini then AGY), then auto-locks
      vault.unlock(fp, clientUnlockKeys.dev);
      queue.triggerWorker();
      await queue.waitForIdle();

      expect(db.getTask(tGemini.id)?.status).toBe('completed');
      expect(db.getTask(tAgyBehind.id)?.status).toBe('completed');
      expect(geminiRuns).toEqual(['Gemini task 1']);
      expect(vault.isUnlocked()).toBe(false); // autoLockOnDrain remains safe
    } finally {
      db.close();
    }
  });

  it('allows agy:* job watches, REST enqueue/retry/replay/branch, and MCP calls while locked, while gating vault-backed models with 403', async () => {
    const tmp = mkTempDir('milo-locked-routes-');
    const fakeAgy = mkFakeAgy(tmp);
    vi.stubEnv('MILO_AGY_BIN', fakeAgy);

    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const ws = new WorkspaceManager(path.join(tmp, 'ws'));
    const jobs = new BackgroundJobManager(path.join(tmp, 'jobs'));
    const fp = 'd'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('test-gemini-key-999999', [
      { label: 'phone', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultFile);
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        yield { kind: 'text', text: 'Gemini done' };
      }
    };
    const runner = new AgentRunner({ workspace: ws, provider, jobs });
    const queue = new QueueManager({ db, vault, runner, jobs, autoLockOnDrain: false });
    const supervisor = new JobSupervisor({ db, jobs, queue, vault, tickMs: 1000 });
    const proxySecret = 'locked-routes-secret';
    const server = new DaemonServer({
      db,
      vault,
      workspace: ws,
      queue,
      jobs,
      supervisor,
      trustedProxySecret: proxySecret
    });

    let bgJobId = '';
    try {
      const bound = await server.listen(0, '127.0.0.1');
      const lockedHeaders = {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': fp,
        'x-client-cert-cn': 'phone'
      };
      const ses = db.createSession({ title: 'Locked route session' });

      // 1. Vault-backed enqueue without unlock key -> 403
      const geminiEnq = await httpJson(bound.port, 'POST', '/api/queue', lockedHeaders, {
        prompt: 'Run Gemini',
        sessionId: ses.id,
        model: 'gemini-4-neon'
      });
      expect(geminiEnq.status).toBe(403);

      // 2. AGY enqueue without unlock key -> 201 and runs to completion!
      const agyEnq = await httpJson(bound.port, 'POST', '/api/queue', lockedHeaders, {
        prompt: 'Run AGY while locked',
        sessionId: ses.id,
        model: 'agy:gemini-4-neon'
      });
      expect(agyEnq.status).toBe(201);
      const agyTaskId = (agyEnq.json.task as { id: string }).id;
      await queue.waitForIdle();
      expect(db.getTask(agyTaskId)?.status).toBe('completed');
      expect(vault.isUnlocked()).toBe(false);

      // 3. Replay AGY task while locked -> 201; replay with gemini model -> 403
      const agyReplay = await httpJson(bound.port, 'POST', `/api/queue/${agyTaskId}/replay`, lockedHeaders, {});
      expect(agyReplay.status).toBe(201);
      await queue.waitForIdle();

      const geminiReplay = await httpJson(bound.port, 'POST', `/api/queue/${agyTaskId}/replay`, lockedHeaders, {
        model: 'gemini-4-neon'
      });
      expect(geminiReplay.status).toBe(403);

      // 4. Retry-now on queued AGY vs queued Gemini while locked
      const queuedAgy = db.createTask({
        prompt: 'Queued AGY backoff',
        model: 'agy:gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'phone',
        sessionId: ses.id
      });
      db.scheduleTaskRetry(queuedAgy.id, new Date(Date.now() + 60_000).toISOString(), 'net');
      const retryAgy = await httpJson(bound.port, 'POST', `/api/queue/${queuedAgy.id}/retry-now`, lockedHeaders);
      expect(retryAgy.status).toBe(200);
      await queue.waitForIdle();
      expect(db.getTask(queuedAgy.id)?.status).toBe('completed');

      const queuedGemini = db.createTask({
        prompt: 'Queued Gemini backoff',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'phone',
        sessionId: ses.id
      });
      const retryGemini = await httpJson(bound.port, 'POST', `/api/queue/${queuedGemini.id}/retry-now`, lockedHeaders);
      expect(retryGemini.status).toBe(403);

      // 5. Session branch with AGY while locked -> 201; with Gemini -> 403
      const branchAgy = await httpJson(bound.port, 'POST', `/api/sessions/${ses.id}/branch`, lockedHeaders, {
        prompt: 'Branch with AGY',
        model: 'agy:gemini-4-neon'
      });
      expect(branchAgy.status).toBe(201);
      await queue.waitForIdle();

      const branchGemini = await httpJson(bound.port, 'POST', `/api/sessions/${ses.id}/branch`, lockedHeaders, {
        prompt: 'Branch with Gemini',
        model: 'gemini-4-neon'
      });
      expect(branchGemini.status).toBe(403);

      // 6. JobSupervisor wakes AGY watch while vault is locked, but keeps Gemini watch gated
      const bgJob = jobs.startJob({
        command: 'echo "alive"; sleep 30',
        cwd: tmp,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        label: 'locked-watch-job'
      });
      bgJobId = bgJob.id;

      const geminiWatch = db.createJobWatch({
        jobId: bgJobId,
        model: 'gemini-4-neon',
        label: 'gemini-watch',
        goal: 'Watch with Gemini',
        checkIntervalSec: 60
      });
      const agyWatch = db.createJobWatch({
        jobId: bgJobId,
        model: 'agy:gemini-4-neon',
        label: 'agy-watch',
        goal: 'Watch with AGY',
        checkIntervalSec: 60
      });

      // Scheduled tick while locked wakes ONLY agyWatch (1), not geminiWatch
      const woke = await supervisor.tick(Date.now() + 120_000);
      expect(woke).toBe(1);
      await queue.waitForIdle();
      expect(db.getJobWatch(agyWatch.id)?.checkCount).toBe(1);
      expect(db.getJobWatch(geminiWatch.id)?.checkCount).toBe(0);

      // REST check-now: AGY watch -> 200; Gemini watch -> 403
      const agyCheckRes = await httpJson(bound.port, 'POST', `/api/job-watches/${agyWatch.id}/check-now`, lockedHeaders);
      expect(agyCheckRes.status).toBe(200);
      await queue.waitForIdle();

      const geminiCheckRes = await httpJson(bound.port, 'POST', `/api/job-watches/${geminiWatch.id}/check-now`, lockedHeaders);
      expect(geminiCheckRes.status).toBe(403);

      // MCP agent_enqueue_task with AGY succeeds while locked; with Gemini fails
      const mcpAgy = await httpJson(bound.port, 'POST', '/mcp', lockedHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'agent_enqueue_task', arguments: { prompt: 'MCP AGY', model: 'agy:gemini-4-neon' } }
      });
      expect((mcpAgy.json.result as { isError: boolean }).isError).toBe(false);
      await queue.waitForIdle();

      const mcpGemini = await httpJson(bound.port, 'POST', '/mcp', lockedHeaders, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'agent_enqueue_task', arguments: { prompt: 'MCP Gemini', model: 'gemini-4-neon' } }
      });
      expect((mcpGemini.json.result as { isError: boolean }).isError).toBe(true);

      // Unlocking with unlockKey still works normally for Gemini
      const unlockedCheck = await httpJson(
        bound.port,
        'POST',
        `/api/job-watches/${geminiWatch.id}/check-now`,
        { ...lockedHeaders, 'x-client-unlock-key': clientUnlockKeys.phone }
      );
      expect(unlockedCheck.status).toBe(200);
      await queue.waitForIdle();
    } finally {
      supervisor.stop();
      if (bgJobId) await jobs.stopJob(bgJobId);
      await server.close();
      db.close();
    }
  });
});
