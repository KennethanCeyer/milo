import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, executeWorkspaceTool, extractFileReferences, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';

const FP = crypto.createHash('sha256').update('test-client').digest('hex');

function makeVault() {
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyTEST_GEMINI_KEY_9999999', [
    { label: 'iphone', fingerprint: FP }
  ]);
  const runtime = new RuntimeKeyVault(vault);
  return { runtime, unlockKey: clientUnlockKeys['iphone'] };
}

describe('QueueManager & AgentRunner sequential execution, steering, reorder, cancel, auto-lock', () => {
  it('executes queued tasks strictly one-by-one, supports reorder, live steering, tool calls, and auto-locks vault on drain', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'));
    try {
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime, unlockKey } = makeVault();

      const executionOrder: string[] = [];
      let activeCount = 0;
      let maxConcurrent = 0;
      let releaseTask1: (() => void) | null = null;

      const fakeProvider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          const firstMsg = params.history[0]?.text ?? '';
          const hasToolResponse = params.history.some((m) => m.role === 'tool');
          const hasSteering = params.history.some((m) => (m.text ?? '').includes('Use TypeScript strict mode'));

          try {
            if (firstMsg.includes('Task 1')) {
              if (!hasToolResponse) {
                yield { kind: 'thought', text: 'Planning file creation for Task 1...' };
                if (releaseTask1) {
                  await new Promise<void>((r) => {
                    const prev = releaseTask1!;
                    releaseTask1 = () => {
                      prev();
                      r();
                    };
                  });
                }
                yield {
                  kind: 'function_call',
                  name: 'write_file',
                  args: { path: 'notes/plan.ts', content: 'export const ok = true;\n' }
                };
              } else {
                executionOrder.push(hasSteering ? 'Task 1 (steered)' : 'Task 1');
                yield { kind: 'thought', text: 'Wrapping up with steering applied.' };
                yield { kind: 'text', text: 'Done! Created [plan.ts](workspace://notes/plan.ts).' };
              }
              return;
            }

            executionOrder.push(firstMsg);
            yield { kind: 'thought', text: `Thinking about ${firstMsg}` };
            yield { kind: 'text', text: `Finished ${firstMsg}` };
          } finally {
            activeCount -= 1;
          }
        }
      };

      releaseTask1 = () => {};
      const runner = new AgentRunner({ workspace, provider: fakeProvider });
      const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: true });

      const streamEvents: string[] = [];
      queue.on('stream', (ev) => streamEvents.push(ev.event));

      runtime.unlock(FP, unlockKey);
      expect(runtime.isUnlocked()).toBe(true);

      // Enqueue Task 1 (blocks on releaseTask1), Task 2, Task 3
      const t1 = queue.enqueue({ prompt: 'Task 1', clientCn: 'iphone' });
      const t2 = queue.enqueue({ prompt: 'Task 2', clientCn: 'iphone' });
      const t3 = queue.enqueue({ prompt: 'Task 3', clientCn: 'iphone' });
      const t4 = queue.enqueue({ prompt: 'Task 4 to delete', clientCn: 'iphone' });

      // Wait briefly until Task 1 enters running state
      await new Promise((r) => setTimeout(r, 40));
      expect(queue.getActiveTaskId()).toBe(t1.id);

      // Reorder queued tasks so Task 3 runs BEFORE Task 2, and delete Task 4
      queue.reorder([t3.id, t2.id]);
      const delRes = queue.deleteOrCancel(t4.id);
      expect(delRes.action).toBe('deleted');

      // Live steer running Task 1
      const steer = queue.steer(t1.id, 'Use TypeScript strict mode');
      expect(steer.content).toBe('Use TypeScript strict mode');

      // Release Task 1 and wait until entire queue drains
      releaseTask1!();
      await queue.waitForIdle();

      expect(maxConcurrent).toBe(1);
      expect(executionOrder).toEqual(['Task 1 (steered)', 'Task 3', 'Task 2']);

      // Verify Task 1 persisted thought, tool_call, tool_result, steering, content, file_ref
      const detail = queue.getTaskDetail(t1.id)!;
      expect(detail.status).toBe('completed');
      const types = new Set(detail.events.map((e) => e.type));
      expect(types.has('thought_delta')).toBe(true);
      expect(types.has('tool_call')).toBe(true);
      expect(types.has('tool_result')).toBe(true);
      expect(types.has('steering')).toBe(true);
      expect(types.has('content_delta')).toBe(true);
      expect(types.has('file_ref')).toBe(true);
      expect(workspace.readTextFile('notes/plan.ts').content).toContain('ok = true');

      // Vault MUST be auto-locked & zeroized once queue drains!
      expect(runtime.isUnlocked()).toBe(false);
      expect(streamEvents).toContain('vault_status');

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cancels a running task cleanly and continues to the next queued task', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-cancel-'));
    try {
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime, unlockKey } = makeVault();

      const fakeProvider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          const text = params.history[0]?.text ?? '';
          if (text.includes('Slow')) {
            yield { kind: 'thought', text: 'Starting slow task...' };
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 5000);
              params.signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new Error('ABORTED'));
              });
            });
          } else {
            yield { kind: 'text', text: 'Fast task completed' };
          }
        }
      };

      const runner = new AgentRunner({ workspace, provider: fakeProvider });
      const queue = new QueueManager({ db, vault: runtime, runner });
      runtime.unlock(FP, unlockKey);

      const slow = queue.enqueue({ prompt: 'Slow task', clientCn: 'iphone' });
      const fast = queue.enqueue({ prompt: 'Fast task', clientCn: 'iphone' });

      await new Promise((r) => setTimeout(r, 30));
      const cancelRes = queue.deleteOrCancel(slow.id);
      expect(cancelRes.action).toBe('cancelled');

      await queue.waitForIdle();
      expect(queue.getTaskDetail(slow.id)?.status).toBe('cancelled');
      expect(queue.getTaskDetail(fast.id)?.status).toBe('completed');

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes all workspace tools safely and extracts markdown file links', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-test-'));
    try {
      const ws = new WorkspaceManager(tmp);
      expect((await executeWorkspaceTool(ws, 'write_file', { path: 'a.txt', content: 'hello world' })).ok).toBe(true);
      expect((await executeWorkspaceTool(ws, 'read_file', { path: 'a.txt' })).content).toBe('hello world');
      expect((await executeWorkspaceTool(ws, 'edit_file', { path: 'a.txt', target: 'world', replacement: 'agy' })).ok).toBe(true);
      expect((await executeWorkspaceTool(ws, 'list_files', {})).ok).toBe(true);
      expect((await executeWorkspaceTool(ws, 'search_files', { query: 'a.txt' })).ok).toBe(true);
      const cmdRes = await executeWorkspaceTool(ws, 'run_command', { command: 'echo $GEMINI_API_KEY && pwd' });
      expect(cmdRes.ok).toBe(true);
      expect(String(cmdRes.stdout).trim()).toContain(ws.rootDir);
      // Verify HOME/.local/bin is automatically prepended to PATH when present
      const localBin = path.join(tmp, '.local', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      fs.writeFileSync(path.join(localBin, 'milo-local-bin-probe'), '#!/bin/sh\necho "local-bin-ok"\n', { mode: 0o755 });
      const probeRes = await executeWorkspaceTool(ws, 'run_command', { command: 'milo-local-bin-probe' });
      expect(probeRes.ok).toBe(true);
      expect(String(probeRes.stdout).trim()).toBe('local-bin-ok');
      expect((await executeWorkspaceTool(ws, 'run_command', { command: '   ' })).ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'delete_file', { path: 'a.txt' })).ok).toBe(true);
      expect((await executeWorkspaceTool(ws, 'unknown_tool', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'git_pull', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'git_create_pr', { repoPath: '', branch: '', title: '' })).ok).toBe(false);
      // Local bare git repo test for git_pull, run_command with cwd, and git_create_pr
      const bareRepo = path.join(tmp, 'origin.git');
      const localRepo = path.join(tmp, 'local-repo');
      const stubBin = path.join(tmp, 'stub-bin');
      fs.mkdirSync(stubBin, { recursive: true });
      fs.writeFileSync(path.join(stubBin, 'gh'), '#!/bin/sh\necho "https://github.com/test/repo/pull/42"\n', { mode: 0o755 });
      const { execSync } = await import('node:child_process');
      execSync(`git init --bare "${bareRepo}" && git clone "${bareRepo}" "${localRepo}"`, { stdio: 'pipe' });
      execSync(`git -C "${localRepo}" config user.email "test@example.com" && git -C "${localRepo}" config user.name "Test" && echo hi > "${localRepo}/README.md" && git -C "${localRepo}" add . && git -C "${localRepo}" commit -m "init" && git -C "${localRepo}" push origin HEAD`, { stdio: 'pipe' });
      const cwdRes = await executeWorkspaceTool(ws, 'run_command', { command: 'pwd', cwd: 'local-repo' });
      expect(cwdRes.ok).toBe(true);
      expect(String(cwdRes.stdout).trim()).toBe(localRepo);
      const pullRes = await executeWorkspaceTool(ws, 'git_pull', { repoPath: 'local-repo' });
      expect(pullRes.ok).toBe(true);
      const prevPath = process.env.PATH;
      const prevGhDir = process.env.GH_CONFIG_DIR;
      process.env.PATH = `${stubBin}:${prevPath ?? ''}`;
      process.env.GH_CONFIG_DIR = path.join(tmp, 'gh-cfg');
      try {
        fs.writeFileSync(path.join(localRepo, 'feature.txt'), 'new change\n');
        const prRes = await executeWorkspaceTool(ws, 'git_create_pr', {
          repoPath: 'local-repo',
          branch: 'feat/test-pr',
          title: 'Add feature',
          body: 'PR body',
          base: 'main'
        });
        expect(prRes.ok).toBe(true);
        expect(prRes.prUrl).toBe('https://github.com/test/repo/pull/42');
        const prResNoBase = await executeWorkspaceTool(ws, 'git_create_pr', {
          repoPath: 'local-repo',
          branch: 'feat/test-pr-2',
          title: 'No base PR',
          body: ''
        });
        expect(prResNoBase.ok).toBe(true);
      } finally {
        process.env.PATH = prevPath;
        if (prevGhDir === undefined) delete process.env.GH_CONFIG_DIR;
        else process.env.GH_CONFIG_DIR = prevGhDir;
      }

      const refs = extractFileReferences('See [app](workspace://src/app.ts) and [img](file:///media/pic.png)');
      expect(refs).toEqual(['src/app.ts', 'media/pic.png']);

      // Verify parallel functionCall parts stay grouped in ONE model turn with rawParts & thoughtSignature
      const { formatReadableError } = await import('../src/agent/runner.js');
      expect(formatReadableError(new Error('{"error":{"code":400,"message":"Bad param"}}'))).toBe('Bad param (400)');
      expect(formatReadableError(new Error('{"message":"Simple json"}'))).toBe('Simple json');
      expect(formatReadableError(new Error('{"empty":true}'))).toBe('{"empty":true}');
      expect(formatReadableError(new Error('{invalid'))).toBe('{invalid');
      expect(formatReadableError('plain err')).toBe('plain err');

      let capturedHistories: unknown[][] = [];
      let turnIdx = 0;
      const parallelProvider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          capturedHistories.push([...params.history]);
          turnIdx += 1;
          if (turnIdx === 1) {
            yield {
              kind: 'function_call',
              name: 'list_files',
              args: { path: '' },
              thoughtSignature: 'sig-abc',
              rawPart: { functionCall: { name: 'list_files', args: { path: '' } }, thoughtSignature: 'sig-abc' }
            };
            yield {
              kind: 'function_call',
              name: 'search_files',
              args: { query: 'a' },
              rawPart: { functionCall: { name: 'search_files', args: { query: 'a' } } }
            };
          } else {
            yield { kind: 'text', text: 'Parallel done' };
          }
        }
      };
      const parallelRunner = new AgentRunner({ workspace: ws, provider: parallelProvider });
      await parallelRunner.runTask({
        prompt: 'List everything',
        apiKey: 'k',
        model: 'gemini-4-neon',
        thinkingBudget: 4096,
        signal: new AbortController().signal,
        callbacks: {
          onThoughtDelta: () => {},
          onContentDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onFileRef: () => {},
          consumePendingSteerings: () => [],
          onSteeringApplied: () => {}
        }
      });
      // Turn 2 history MUST have 3 entries: [user, single model turn with 2 rawParts, single tool turn with 2 functionResponses]
      expect(capturedHistories[1]).toHaveLength(3);
      const modelTurn = capturedHistories[1][1] as { role: string; rawParts: Array<{ thoughtSignature?: string }> };
      expect(modelTurn.role).toBe('model');
      expect(modelTurn.rawParts).toHaveLength(2);
      expect(modelTurn.rawParts[0].thoughtSignature).toBe('sig-abc');
      const toolTurn = capturedHistories[1][2] as { role: string; functionResponses: unknown[] };
      expect(toolTurn.role).toBe('tool');
      expect(toolTurn.functionResponses).toHaveLength(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries transient fetch failures, supports unlimited turns, prevents empty completion, and runs different sessions concurrently', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resilience-test-'));
    try {
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const { runtime, unlockKey } = makeVault();
      const { BackgroundJobManager } = await import('../src/agent/jobs.js');
      const { isTransientProviderError, formatReadableError } = await import('../src/agent/runner.js');
      const jobs = new BackgroundJobManager(path.join(tmp, 'jobs'));

      // 1. Transient error detection & cause unwrapping
      const netErr = new Error('fetch failed');
      (netErr as Error & { cause?: unknown }).cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      expect(isTransientProviderError(netErr)).toBe(true);
      expect(formatReadableError(netErr)).toContain('ECONNRESET');
      expect(isTransientProviderError(new Error('503 Service Unavailable'))).toBe(true);
      expect(isTransientProviderError(new Error('Invalid API key'))).toBe(false);

      // 2. Background job lifecycle + wait_seconds + run_command failure output & timeout
      const bgStart = await executeWorkspaceTool(workspace, 'start_background_job', {
        command: 'echo "tick-1"; sleep 5; echo "tick-2"',
        label: 'long-job'
      }, undefined, { jobs });
      expect(bgStart.ok).toBe(true);
      const jobId = (bgStart.job as { id: string }).id;
      const waitRes = await executeWorkspaceTool(workspace, 'wait_seconds', { seconds: 0.06, reason: 'poll' });
      expect(waitRes.ok).toBe(true);
      const checkRes = await executeWorkspaceTool(workspace, 'check_background_job', { jobId, tailLines: 20 }, undefined, { jobs });
      expect(checkRes.ok).toBe(true);
      expect((checkRes.job as { tail: string }).tail).toContain('tick-1');
      const listRes = await executeWorkspaceTool(workspace, 'list_background_jobs', {}, undefined, { jobs });
      expect(listRes.ok).toBe(true);
      expect((listRes.jobs as unknown[]).length).toBeGreaterThanOrEqual(1);
      const stopRes = await executeWorkspaceTool(workspace, 'stop_background_job', { jobId }, undefined, { jobs });
      expect(stopRes.ok).toBe(true);
      expect((stopRes.job as { status: string }).status).toBe('stopped');
      expect((await executeWorkspaceTool(workspace, 'check_background_job', { jobId: 'job_0000000000' }, undefined, { jobs })).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'stop_background_job', { jobId: 'job_0000000000' }, undefined, { jobs })).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'start_background_job', { command: '' }, undefined, { jobs })).ok).toBe(false);

      // run_command preserves stdout/stderr on non-zero exit
      const failCmd = await executeWorkspaceTool(workspace, 'run_command', { command: 'echo "out-line"; echo "err-line" >&2; exit 7' });
      expect(failCmd.ok).toBe(false);
      expect(failCmd.exitCode).toBe(7);
      expect(String(failCmd.stdout)).toContain('out-line');
      expect(String(failCmd.stderr)).toContain('err-line');

      // 3. Transient retry + >12 unlimited turns + empty-text summary nudge
      let flakyAttempts = 0;
      let multiTurnCount = 0;
      const resilientProvider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          const prompt = params.history[0]?.text ?? '';
          if (prompt === 'flaky-and-deep') {
            if (flakyAttempts === 0) {
              flakyAttempts += 1;
              throw netErr;
            }
            multiTurnCount += 1;
            if (multiTurnCount <= 14) {
              yield { kind: 'function_call', name: 'list_files', args: { path: '' } };
              return;
            }
            // Turn 15: emit only thought (no text) to trigger summary nudge
            if (params.tools.length > 0) {
              yield { kind: 'thought', text: 'Finished all 14 tool turns.' };
              return;
            }
            // Nudge turn (tools: []) produces final summary
            yield { kind: 'text', text: 'Completed 14 turns after retry.' };
            return;
          }
          // Explicit maxTurns cap test
          if (prompt === 'capped-task') {
            if (params.tools.length > 0) {
              yield { kind: 'function_call', name: 'list_files', args: { path: '' } };
              return;
            }
            yield { kind: 'text', text: 'Wrapped up at turn cap.' };
            return;
          }
          yield { kind: 'text', text: 'ok' };
        }
      };

      const runner = new AgentRunner({ workspace, provider: resilientProvider, jobs, maxRetries: 2, retryBaseDelayMs: 10 });
      let finalOut = '';
      const thoughts: string[] = [];
      await runner.runTask({
        prompt: 'flaky-and-deep',
        apiKey: 'k',
        model: 'gemini-4-neon',
        thinkingBudget: 4096,
        signal: new AbortController().signal,
        callbacks: {
          onThoughtDelta: (t) => thoughts.push(t),
          onContentDelta: (t) => { finalOut += t; },
          onToolCall: () => {},
          onToolResult: () => {},
          onFileRef: () => {},
          consumePendingSteerings: () => [],
          onSteeringApplied: () => {}
        }
      });
      expect(multiTurnCount).toBe(16);
      expect(thoughts.some((t) => t.includes('Retrying (1/2)'))).toBe(true);
      expect(finalOut).toBe('Completed 14 turns after retry.');

      // Explicit maxTurns cap forces summary turn
      const cappedRunner = new AgentRunner({ workspace, provider: resilientProvider, maxTurns: 2, retryBaseDelayMs: 10 });
      let cappedOut = '';
      await cappedRunner.runTask({
        prompt: 'capped-task',
        apiKey: 'k',
        model: 'gemini-4-neon',
        thinkingBudget: 4096,
        signal: new AbortController().signal,
        callbacks: {
          onThoughtDelta: () => {},
          onContentDelta: (t) => { cappedOut += t; },
          onToolCall: () => {},
          onToolResult: () => {},
          onFileRef: () => {},
          consumePendingSteerings: () => [],
          onSteeringApplied: () => {}
        }
      });
      expect(cappedOut).toBe('Wrapped up at turn cap.');

      // 4. Cross-session concurrency + intra-session sequential ordering
      const proj = db.createProject({ name: 'P', directory: '' });
      const sesA = db.createSession({ projectId: proj.id, title: 'A' });
      const sesB = db.createSession({ projectId: proj.id, title: 'B' });

      let runningNow = 0;
      let peakConcurrent = 0;
      const orderA: string[] = [];
      let releaseBoth!: () => void;
      const gate = new Promise<void>((r) => { releaseBoth = r; });

      const concurrentProvider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          const text = params.history[params.history.length - 1]?.text ?? '';
          runningNow += 1;
          peakConcurrent = Math.max(peakConcurrent, runningNow);
          try {
            if (text === 'A1' || text === 'B1') {
              if (peakConcurrent >= 2) releaseBoth();
              await Promise.race([gate, new Promise((r) => setTimeout(r, 400))]);
            }
            if (text.startsWith('A')) orderA.push(text);
            yield { kind: 'text', text: `Done ${text}` };
          } finally {
            runningNow -= 1;
          }
        }
      };

      const concRunner = new AgentRunner({ workspace, provider: concurrentProvider });
      const queue = new QueueManager({ db, vault: runtime, runner: concRunner, maxConcurrentSessions: 2 });
      runtime.unlock(FP, unlockKey);

      queue.enqueue({ prompt: 'A1', sessionId: sesA.id, clientCn: 'iphone' });
      queue.enqueue({ prompt: 'A2', sessionId: sesA.id, clientCn: 'iphone' });
      queue.enqueue({ prompt: 'B1', sessionId: sesB.id, clientCn: 'iphone' });

      await queue.waitForIdle();
      expect(peakConcurrent).toBe(2);
      expect(orderA).toEqual(['A1', 'A2']);
      expect(db.ping()).toBe(true);

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
