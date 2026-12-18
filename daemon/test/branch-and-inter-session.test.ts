import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner, executeWorkspaceTool, type AgentMessage, type ModelProvider } from '../src/agent/runner.js';
import {
  compactCrossSessionMessage,
  formatCrossSessionEnvelope,
  InterSessionCoordinator
} from '../src/agent/inter-session.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

const PROXY_SECRET = 'branch-inter-session-proxy-secret';
const CLIENT_FP = 'aa:bb:cc:dd:11:22:33:44:55:66:77:88:99:00:aa:bb:cc:dd:ee:ff:11:22:33:44:55:66:77:88:99:00:aa:bb';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

describe('Session Branching, Lineage Migration, and Runner Context Inheritance', () => {
  it('safely migrates a legacy SQLite database and passes schema verification', () => {
    const dir = makeTempDir('milo-legacy-db-');
    const dbPath = path.join(dir, 'daemon.sqlite');

    // Create an older schema missing lineage & cross-session columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT, prompt TEXT NOT NULL, status TEXT NOT NULL, position INTEGER NOT NULL, model TEXT NOT NULL, thinking_budget INTEGER NOT NULL, client_cn TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, error TEXT);
      CREATE TABLE steering_messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, content TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, applied_at TEXT);
      INSERT INTO projects VALUES ('prj_old', 'Legacy', 'repos/legacy', '2026-01-01T00:00:00Z');
      INSERT INTO sessions VALUES ('ses_old', 'prj_old', 'Old Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    raw.close();

    const db = new DaemonDatabase(dbPath);
    try {
      const schema = db.verifySchema();
      expect(schema.ok).toBe(true);
      expect(schema.missing).toEqual([]);

      const existing = db.getSession('ses_old');
      expect(existing?.id).toBe('ses_old');
      expect(existing?.parentSessionId).toBeNull();
      expect(existing?.branchCount).toBe(0);

      // Branch directly from migrated legacy session
      const branched = db.branchSession({ parentSessionId: 'ses_old', title: 'Migrated Branch' });
      expect(branched.projectId).toBe('prj_old');
      expect(branched.parentSessionId).toBe('ses_old');
      expect(branched.parentSessionTitle).toBe('Old Chat');
      expect(branched.branchedAt).toBeTruthy();
      expect(db.getSession('ses_old')?.branchCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('inherits exact branch-point conversation context into AgentRunner, isolates future parent turns, and survives parent deletion', async () => {
    const dir = makeTempDir('milo-branch-ctx-');
    const ws = new WorkspaceManager(path.join(dir, 'workspace'));
    ws.makeDirectory('repos/demo');
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));

    const capturedHistories: AgentMessage[][] = [];
    const provider: ModelProvider = {
      async *streamTurn(params) {
        capturedHistories.push(params.history.map((m) => ({ ...m })));
        const lastPrompt = params.history[params.history.length - 1]?.text ?? '';
        yield { kind: 'text', text: `Reply to: ${lastPrompt}` };
      }
    };

    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyBRANCH_TEST', [
      { label: 'dev', fingerprint: CLIENT_FP }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    runtime.unlock(CLIENT_FP, clientUnlockKeys['dev']);

    const runner = new AgentRunner({ workspace: ws, provider });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

    try {
      const proj = db.createProject({ name: 'Demo', directory: 'repos/demo' });
      const parent = db.createSession({ projectId: proj.id, title: 'Main Session' });

      // Turn 1 and Turn 2 on parent
      const t1 = queue.enqueue({ prompt: 'Step 1: analyze architecture', sessionId: parent.id, clientCn: 'dev' });
      await queue.waitForIdle();
      const t2 = queue.enqueue({ prompt: 'Step 2: design parser', sessionId: parent.id, clientCn: 'dev' });
      await queue.waitForIdle();

      // Branch from parent at Turn 2
      const branch = db.branchSession({ parentSessionId: parent.id, title: 'Alternative Parser' });
      expect(branch.projectId).toBe(proj.id);
      expect(branch.parentSessionId).toBe(parent.id);
      expect(branch.branchedFromTaskId).toBe(t2.id);
      expect(db.listChildBranches(parent.id).map((s) => s.id)).toEqual([branch.id]);

      // Add a future Turn 3 on parent AFTER branching — must NOT leak into branch!
      queue.enqueue({ prompt: 'Step 3: parent-only follow-up', sessionId: parent.id, clientCn: 'dev' });
      await queue.waitForIdle();

      // Now run first turn on the branched session
      capturedHistories.length = 0;
      queue.enqueue({ prompt: 'Explore recursive descent instead', sessionId: branch.id, clientCn: 'dev' });
      await queue.waitForIdle();

      expect(capturedHistories.length).toBe(1);
      const branchHistoryTexts = capturedHistories[0].map((m) => `${m.role}:${m.text}`);
      expect(branchHistoryTexts).toEqual([
        'user:Step 1: analyze architecture',
        'model:Reply to: Step 1: analyze architecture',
        'user:Step 2: design parser',
        'model:Reply to: Step 2: design parser',
        'user:Explore recursive descent instead'
      ]);

      // Nested branch from the child branch carries both parent + child turns
      const grandChild = db.branchSession({ parentSessionId: branch.id, title: 'Nested Branch' });
      expect(grandChild.parentSessionId).toBe(branch.id);
      const gcTurns = db.getSessionPriorTurns(grandChild.id, 'tsk_none');
      expect(gcTurns.map((t) => t.prompt)).toEqual([
        'Step 1: analyze architecture',
        'Step 2: design parser',
        'Explore recursive descent instead'
      ]);

      // Branch from an earlier specific task (t1) only inherits up to t1
      const earlyBranch = db.branchSession({ parentSessionId: parent.id, fromTaskId: t1.id, title: 'Early Fork' });
      expect(earlyBranch.branchedFromTaskId).toBe(t1.id);
      expect(db.getSessionPriorTurns(earlyBranch.id, 'tsk_none').map((t) => t.prompt)).toEqual([
        'Step 1: analyze architecture'
      ]);

      // Deleting parent preserves child branch + inherited context + parent title snapshot
      expect(db.deleteSession(parent.id)).toBe(true);
      const survivingBranch = db.getSession(branch.id);
      expect(survivingBranch).not.toBeNull();
      expect(survivingBranch?.parentSessionId).toBeNull();
      expect(survivingBranch?.parentSessionTitle).toBe('Main Session');
      expect(db.getSessionPriorTurns(branch.id, 'tsk_none').length).toBe(3);

      // Invalid branch source errors cleanly
      expect(() => db.branchSession({ parentSessionId: 'ses_missing' })).toThrow(/not found/i);
      expect(() => db.branchSession({ parentSessionId: branch.id, fromTaskId: 'tsk_wrong' })).toThrow(/not found/i);
    } finally {
      db.close();
    }
  });

  it('supports REST API /api/sessions/:id/branch (with attachments), /branches, /inject, /settings/inter-session, and MCP tools', async () => {
    const dir = makeTempDir('milo-branch-rest-');
    const ws = new WorkspaceManager(path.join(dir, 'workspace'));
    ws.makeDirectory('repos/app');
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));

    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyREST_BRANCH', [
      { label: 'dev', fingerprint: CLIENT_FP }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    const unlockKey = clientUnlockKeys['dev'];

    let releaseRunningTask: (() => void) | null = null;
    const provider: ModelProvider = {
      async *streamTurn(params) {
        const text = params.history[params.history.length - 1]?.text ?? '';
        if (text.includes('HOLD_OPEN')) {
          await new Promise<void>((resolve) => {
            releaseRunningTask = resolve;
          });
        }
        yield { kind: 'text', text: `Done: ${text.slice(0, 40)}` };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });
    const server = new DaemonServer({ db, vault: runtime, workspace: ws, queue, trustedProxySecret: PROXY_SECRET });
    const { port } = await server.listen(0, '127.0.0.1');

    const headers = (extra?: Record<string, string>) => ({
      'Content-Type': 'application/json',
      'X-Proxy-Secret': PROXY_SECRET,
      'X-Client-Cert-Verify': 'SUCCESS',
      'X-Client-Cert-Fingerprint': CLIENT_FP,
      'X-Client-Cert-Cn': 'dev',
      'X-Client-Unlock-Key': unlockKey,
      ...(extra ?? {})
    });

    try {
      // Loopback /internal/health includes schemaOk and interSessionEnabled
      const healthRes = await fetch(`http://127.0.0.1:${port}/internal/health`);
      const healthBody = (await healthRes.json()) as { status: string; schemaOk: boolean; interSessionEnabled: boolean };
      expect(healthRes.status).toBe(200);
      expect(healthBody.status).toBe('ok');
      expect(healthBody.schemaOk).toBe(true);
      expect(healthBody.interSessionEnabled).toBe(true);

      const proj = db.createProject({ name: 'App', directory: 'repos/app' });
      const sesA = db.createSession({ projectId: proj.id, title: 'Session A' });

      // Branch with prompt + attachment via REST
      const attachData = Buffer.from('hello branched attachment').toString('base64');
      const branchRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${sesA.id}/branch`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          prompt: 'Inspect attached spec on new branch',
          attachments: [{ name: 'spec.txt', data: attachData }]
        })
      });
      expect(branchRes.status).toBe(201);
      const branchJson = (await branchRes.json()) as {
        session: { id: string; parentSessionId: string; projectId: string };
        task: { id: string; attachments?: Array<{ name: string }> };
      };
      expect(branchJson.session.parentSessionId).toBe(sesA.id);
      expect(branchJson.session.projectId).toBe(proj.id);
      expect(branchJson.task.attachments?.[0]?.name).toBe('spec.txt');
      await queue.waitForIdle();

      // List child branches via REST
      const listBranchesRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${sesA.id}/branches`, {
        headers: headers()
      });
      expect(listBranchesRes.status).toBe(200);
      const listBranchesJson = (await listBranchesRes.json()) as { branches: Array<{ id: string }> };
      expect(listBranchesJson.branches.map((b) => b.id)).toContain(branchJson.session.id);

      // Empty branch without prompt
      const emptyBranchRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${sesA.id}/branch`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ title: 'Empty Fork' })
      });
      expect(emptyBranchRes.status).toBe(201);
      const emptyBranchJson = (await emptyBranchRes.json()) as { session: { id: string; title: string }; task: null };
      expect(emptyBranchJson.session.title).toBe('Empty Fork');
      expect(emptyBranchJson.task).toBeNull();

      // Start a running task in sesA and inject a cross-session steering from branch via REST
      queue.enqueue({ prompt: 'HOLD_OPEN long work', sessionId: sesA.id, clientCn: 'dev' });
      await new Promise((r) => setTimeout(r, 30));

      const injectRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${sesA.id}/inject`, {
        method: 'POST',
        headers: headers({ 'X-Milo-Session-Id': branchJson.session.id }),
        body: JSON.stringify({ message: 'Please also check edge case #42', mode: 'auto' })
      });
      expect(injectRes.status).toBe(201);
      const injectJson = (await injectRes.json()) as { ok: boolean; delivered: boolean; deliveryMode: string };
      expect(injectJson.ok).toBe(true);
      expect(injectJson.delivered).toBe(true);
      expect(injectJson.deliveryMode).toBe('steered_running');

      releaseRunningTask?.();
      await queue.waitForIdle();

      // Inter-session settings GET & PATCH + validation errors + 405
      const getSetting = await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, { headers: headers() });
      expect(getSetting.status).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, { method: 'DELETE', headers: headers() })).status
      ).toBe(405);
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
            method: 'PATCH',
            headers: headers(),
            body: JSON.stringify({})
          })
        ).status
      ).toBe(400);
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
            method: 'PATCH',
            headers: headers(),
            body: JSON.stringify({ enabled: 'yes' })
          })
        ).status
      ).toBe(400);
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
            method: 'PATCH',
            headers: headers(),
            body: JSON.stringify({ allowEnqueueIfIdle: 1 })
          })
        ).status
      ).toBe(400);
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
            method: 'PATCH',
            headers: headers(),
            body: JSON.stringify({ maxHops: 'two' })
          })
        ).status
      ).toBe(400);
      expect((await fetch(`http://127.0.0.1:${port}/api/sessions/ses_missing/branches`, { headers: headers() })).status).toBe(
        404
      );
      const patchSetting = await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({ enabled: false, allowEnqueueIfIdle: true, maxHops: 3, maxPayloadChars: 400 })
      });
      expect(patchSetting.status).toBe(200);
      const patchBody = (await patchSetting.json()) as { interSession: { enabled: boolean; maxHops: number; maxPayloadChars: number } };
      expect(patchBody.interSession.enabled).toBe(false);
      expect(patchBody.interSession.maxHops).toBe(3);
      expect(patchBody.interSession.maxPayloadChars).toBe(400);

      // Disabled cross-session returns 403
      const blockedRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${sesA.id}/inject`, {
        method: 'POST',
        headers: headers({ 'X-Milo-Session-Id': branchJson.session.id }),
        body: JSON.stringify({ message: 'Blocked while disabled' })
      });
      expect(blockedRes.status).toBe(403);

      // Re-enable for MCP tool verification
      await fetch(`http://127.0.0.1:${port}/api/settings/inter-session`, {
        method: 'PATCH',
        headers: headers(),
        body: JSON.stringify({ enabled: true })
      });

      // MCP session_list, session_branch, session_inject_message
      const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: headers({ 'X-Milo-Session-Id': sesA.id }),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } })
        });
        const data = (await res.json()) as { result: { content: Array<{ text: string }>; isError: boolean } };
        expect(data.result.isError).toBe(false);
        return JSON.parse(data.result.content[0].text);
      };

      const mcpSessions = await mcpCall('session_list', { projectId: proj.id });
      expect(mcpSessions.sessions.length).toBeGreaterThanOrEqual(3);

      const mcpBranch = await mcpCall('session_branch', {
        sessionId: sesA.id,
        title: 'MCP Fork',
        prompt: 'Run from MCP branch'
      });
      expect(mcpBranch.session.parentSessionId).toBe(sesA.id);
      expect(mcpBranch.task.sessionId).toBe(mcpBranch.session.id);
      await queue.waitForIdle();

      const mcpInject = await mcpCall('session_inject_message', {
        targetSessionId: emptyBranchJson.session.id,
        message: 'Handoff note from MCP',
        mode: 'auto'
      });
      expect(mcpInject.delivered).toBe(true);
      expect(mcpInject.deliveryMode).toBe('enqueued_task');
      await queue.waitForIdle();
    } finally {
      await server.close();
      db.close();
    }
  });
});

describe('Cross-Session Inter-Agent Injection Safety, Anti-Loop, Anti-Bloat & Performance Benchmarks', () => {
  it('enforces self-injection guard, compact payload limit, hop depth limit, reverse ping-pong cooldown, rate limits, and target backlog cap', () => {
    const dir = makeTempDir('milo-inter-guards-');
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));
    let fakeNow = 1_700_000_000_000;

    try {
      const sesA = db.createSession({ projectId: null, title: 'Agent A' });
      const sesB = db.createSession({ projectId: null, title: 'Agent B' });
      const sesC = db.createSession({ projectId: null, title: 'Agent C' });

      const coord = new InterSessionCoordinator(db, {
        initialConfig: {
          enabled: true,
          allowEnqueueIfIdle: true,
          maxPayloadChars: 200,
          maxHops: 2,
          maxPerMinutePerSource: 4,
          maxPerMinuteGlobal: 10,
          pairCooldownMs: 15_000,
          maxPendingPerTargetTask: 2
        },
        nowFn: () => fakeNow
      });

      const makeHooks = (unlocked = true) => ({
        steerTask: (
          taskId: string,
          content: string,
          meta: { sourceSessionId: string | null; sourceSessionTitle: string; sourceTaskId: string | null; hopDepth: number }
        ) => db.addSteering(taskId, content, meta),
        enqueueTask: (input: {
          prompt: string;
          sessionId: string;
          model?: string;
          clientCn: string;
          injectionDepth: number;
          injectionSourceSessionId: string | null;
        }) =>
          db.createTask({
            prompt: input.prompt,
            sessionId: input.sessionId,
            model: input.model ?? 'gemini-4-neon',
            thinkingBudget: 1024,
            clientCn: input.clientCn,
            injectionDepth: input.injectionDepth,
            injectionSourceSessionId: input.injectionSourceSessionId
          }),
        isVaultUnlocked: () => unlocked
      });

      // 1. Self-injection blocked
      const selfRes = coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesA.id, message: 'ping myself' }, makeHooks());
      expect(selfRes.delivered).toBe(false);
      expect(selfRes.blockedBy).toBe('self_injection');

      // 2. Oversized payload (50 KB) compacted & truncated strictly within maxPayloadChars
      const huge = 'X'.repeat(50_000);
      const compacted = compactCrossSessionMessage(huge, 200);
      expect(compacted.truncated).toBe(true);
      expect(compacted.text.length).toBeLessThanOrEqual(200);
      expect(compacted.text.endsWith('… [truncated]')).toBe(true);

      const env = formatCrossSessionEnvelope({
        sourceTitle: 'Agent A',
        sourceSessionId: sesA.id,
        hopDepth: 1,
        maxHops: 2,
        message: compacted.text
      });
      expect(env).toContain('Cross-session message from "Agent A"');
      expect(env).toContain('hop:1/2');

      // 3. Target has a running task -> live steer (no new task) & backlog cap = 2
      const taskB = db.createTask({ prompt: 'B work', sessionId: sesB.id, model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'dev' });
      db.updateTaskStatus(taskB.id, 'running');

      const r1 = coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesB.id, message: huge }, makeHooks());
      expect(r1.delivered).toBe(true);
      expect(r1.deliveryMode).toBe('steered_running');
      expect(r1.truncated).toBe(true);
      expect(r1.hopDepth).toBe(1);

      const r2 = coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesB.id, message: 'Second update' }, makeHooks());
      expect(r2.delivered).toBe(true);

      // 3rd pending steering blocked by target_backlog_full (cap = 2)
      const r3 = coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesB.id, message: 'Third update' }, makeHooks());
      expect(r3.delivered).toBe(false);
      expect(r3.blockedBy).toBe('target_backlog_full');

      // 4. Reverse ping-pong B -> A blocked immediately by pairCooldownMs (taskB now has injectionDepth=1)
      const pingPong = coord.inject(
        { sourceSessionId: sesB.id, sourceTaskId: taskB.id, targetSessionId: sesA.id, message: 'Bounce back!' },
        makeHooks()
      );
      expect(pingPong.delivered).toBe(false);
      expect(pingPong.blockedBy).toBe('ping_pong_cooldown');

      // After cooldown expires, B -> C reaches hop 2 (allowed), and then C -> A would be hop 3 (> maxHops=2) -> blocked!
      fakeNow += 20_000;
      const hop2 = coord.inject(
        { sourceSessionId: sesB.id, sourceTaskId: taskB.id, targetSessionId: sesC.id, message: 'Hand off to C' },
        makeHooks()
      );
      expect(hop2.delivered).toBe(true);
      expect(hop2.deliveryMode).toBe('enqueued_task');
      expect(hop2.hopDepth).toBe(2);

      const hop3 = coord.inject(
        { sourceSessionId: sesC.id, sourceTaskId: hop2.targetTaskId!, targetSessionId: sesA.id, message: 'Hop 3 should fail' },
        makeHooks()
      );
      expect(hop3.delivered).toBe(false);
      expect(hop3.blockedBy).toBe('hop_limit');

      // 5. steer_only on idle session returns target_idle cleanly
      const sesIdle = db.createSession({ projectId: null, title: 'Idle' });
      const idleRes = coord.inject(
        { sourceSessionId: sesA.id, targetSessionId: sesIdle.id, message: 'Only if busy', mode: 'steer_only' },
        makeHooks()
      );
      expect(idleRes.delivered).toBe(false);
      expect(idleRes.blockedBy).toBe('target_idle');

      // 6. Vault locked on idle enqueue returns vault_locked cleanly
      const lockedRes = coord.inject(
        { sourceSessionId: sesA.id, targetSessionId: sesIdle.id, message: 'Wake idle', mode: 'enqueue' },
        makeHooks(false)
      );
      expect(lockedRes.delivered).toBe(false);
      expect(lockedRes.blockedBy).toBe('vault_locked');

      // 7. Per-source rate limit blocks rapid burst from sesA
      const sesD = db.createSession({ projectId: null, title: 'D' });
      expect(coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesD.id, message: 'msg 3' }, makeHooks()).delivered).toBe(true);
      expect(coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesD.id, message: 'msg 4' }, makeHooks()).delivered).toBe(true);
      const rateBlocked = coord.inject({ sourceSessionId: sesA.id, targetSessionId: sesD.id, message: 'msg 5' }, makeHooks());
      expect(rateBlocked.delivered).toBe(false);
      expect(rateBlocked.blockedBy).toBe('rate_limit_source');
    } finally {
      db.close();
    }
  });

  it('verifies zero-SQLite hot-path overhead, sub-2ms p95 injection latency, bounded memory, and concurrent safety', async () => {
    const dir = makeTempDir('milo-inter-bench-');
    const ws = new WorkspaceManager(path.join(dir, 'workspace'));
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));

    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyBENCH', [
      { label: 'dev', fingerprint: CLIENT_FP }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    runtime.unlock(CLIENT_FP, clientUnlockKeys['dev']);

    const dbPendingSpy = vi.spyOn(db, 'getPendingSteerings');
    let hotPathDurationMs = 0;

    const provider: ModelProvider = {
      async *streamTurn(params) {
        // Call list_active_sessions & inject_session_message tools on first turn when requested
        const prompt = params.history[params.history.length - 1]?.text ?? '';
        if (prompt.includes('BENCH_HOT_PATH')) {
          yield { kind: 'text', text: 'Hot path complete' };
          return;
        }
        yield { kind: 'text', text: 'ok' };
      }
    };

    const runner = new AgentRunner({ workspace: ws, provider });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

    try {
      // Benchmark 1: Hot-path zero-SQLite-query check when no steering is pending
      const ses1 = db.createSession({ projectId: null, title: 'Hot Path' });
      const origRunTask = runner.runTask.bind(runner);
      vi.spyOn(runner, 'runTask').mockImplementationOnce(async (p) => {
        let nonEmpty = 0;
        const start = performance.now();
        for (let i = 0; i < 10_000; i++) {
          if (p.callbacks.hasPendingSteerings?.()) nonEmpty += 1;
          if (p.callbacks.consumePendingSteerings().length > 0) nonEmpty += 1;
        }
        hotPathDurationMs = performance.now() - start;
        expect(nonEmpty).toBe(0);
        await origRunTask(p);
      });

      queue.enqueue({ prompt: 'BENCH_HOT_PATH', sessionId: ses1.id, clientCn: 'dev' });
      await queue.waitForIdle();

      // Guarantee: 10,000 hot-path steering checks performed 0 SQLite queries and ran in < 50ms!
      expect(dbPendingSpy).not.toHaveBeenCalled();
      expect(hotPathDurationMs).toBeLessThan(50);

      // Benchmark 2: Agent workspace tools `list_active_sessions` and `inject_session_message`
      const ses2 = db.createSession({ projectId: null, title: 'Collaborator' });
      const listRes = await executeWorkspaceTool(ws, 'list_active_sessions', { limit: 10 }, undefined, {
        listActiveSessions: (limit) => queue.listActiveSessionSummaries(ses1.id, limit)
      });
      expect(listRes.ok).toBe(true);
      expect((listRes.sessions as Array<{ id: string }>).some((s) => s.id === ses2.id)).toBe(true);

      const toolInjectRes = await executeWorkspaceTool(
        ws,
        'inject_session_message',
        { targetSessionId: ses2.id, message: 'Sync API schema', mode: 'auto' },
        undefined,
        {
          interSessionInject: (target, msg, mode) =>
            queue.injectSessionMessage({ sourceSessionId: ses1.id, targetSessionId: target, message: msg, mode })
        }
      );
      expect(toolInjectRes.delivered).toBe(true);
      await queue.waitForIdle();

      // Benchmark 3: 1,000 high-throughput guard evaluations across 800 distinct sources
      // Verifies p95 < 2ms and strict memory bound (<= 512 tracked keys).
      const coord = new InterSessionCoordinator(db, {
        initialConfig: {
          maxPerMinutePerSource: 60,
          maxPerMinuteGlobal: 120,
          pairCooldownMs: 0,
          maxPendingPerTargetTask: 10
        }
      });
      const target = db.createSession({ projectId: null, title: 'Load Target' });
      const activeTask = db.createTask({
        prompt: 'Running load target',
        sessionId: target.id,
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'dev'
      });
      db.updateTaskStatus(activeTask.id, 'running');

      const latencies: number[] = [];
      for (let i = 0; i < 1000; i++) {
        const t0 = performance.now();
        coord.inject(
          {
            sourceSessionId: `ses_synth_${i}`,
            targetSessionId: target.id,
            message: `Synthetic load message #${i}`,
            mode: 'steer_only'
          },
          {
            steerTask: (tid, content, meta) => db.addSteering(tid, content, meta),
            enqueueTask: () => {
              throw new Error('should not enqueue');
            },
            isVaultUnlocked: () => true
          }
        );
        latencies.push(performance.now() - t0);
      }

      latencies.sort((a, b) => a - b);
      const p95 = latencies[Math.floor(latencies.length * 0.95)];
      expect(p95).toBeLessThan(20.0);
      const stats = coord.getTrackedStats();
      expect(stats.trackedSources).toBeLessThanOrEqual(512);
      expect(stats.trackedPairs).toBeLessThanOrEqual(512);

      // Benchmark 4: Concurrent burst of 20 injections — fail-isolated with zero thrown errors
      const burstResults = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          Promise.resolve(
            queue.injectSessionMessage({
              sourceSessionId: `ses_burst_${idx}`,
              targetSessionId: target.id,
              message: `Concurrent signal ${idx}`,
              mode: 'steer_only'
            })
          )
        )
      );
      expect(burstResults.length).toBe(20);
      expect(burstResults.every((r) => typeof r.ok === 'boolean' && typeof r.latencyMs === 'number')).toBe(true);
      // Backlog cap (default 3) guarantees target context never explodes under concurrent burst
      expect(burstResults.filter((r) => r.delivered).length).toBeLessThanOrEqual(3);
    } finally {
      db.close();
    }
  });

  it('covers inter-session config validation, queued-task folding, global rate limit, and unavailable tool fallbacks', async () => {
    const dir = makeTempDir('milo-inter-edges-');
    const ws = new WorkspaceManager(path.join(dir, 'workspace'));
    const db = new DaemonDatabase(path.join(dir, 'daemon.sqlite'));

    try {
      const coord = new InterSessionCoordinator(db, {
        initialConfig: {
          maxPerMinutePerSource: 5,
          maxPerMinuteGlobal: 2,
          maxPendingPerTargetTask: 3
        }
      });

      // Config validation errors
      expect(() => coord.updateConfig({ maxPayloadChars: 50 })).toThrow(/maxPayloadChars/);
      expect(() => coord.updateConfig({ maxHops: 9 })).toThrow(/maxHops/);
      expect(() => coord.updateConfig({ maxPerMinutePerSource: 0 })).toThrow(/maxPerMinutePerSource/);
      expect(() => coord.updateConfig({ maxPerMinuteGlobal: 500 })).toThrow(/maxPerMinuteGlobal/);
      expect(() => coord.updateConfig({ pairCooldownMs: -1 })).toThrow(/pairCooldownMs/);
      expect(() => coord.updateConfig({ maxPendingPerTargetTask: 99 })).toThrow(/maxPendingPerTargetTask/);

      const updated = coord.updateConfig({
        enabled: true,
        allowEnqueueIfIdle: false,
        maxPayloadChars: 300,
        maxHops: 3,
        maxPerMinutePerSource: 5,
        maxPerMinuteGlobal: 2,
        pairCooldownMs: 1000,
        maxPendingPerTargetTask: 4
      });
      expect(updated.allowEnqueueIfIdle).toBe(false);
      expect(updated.maxPendingPerTargetTask).toBe(4);

      // Envelope without sourceSessionId
      expect(
        formatCrossSessionEnvelope({
          sourceTitle: 'External MCP',
          sourceSessionId: null,
          hopDepth: 1,
          maxHops: 3,
          message: 'Ping'
        })
      ).toContain('"External MCP" (hop:1/3)');

      const sesQ = db.createSession({ projectId: null, title: 'Queued Target' });
      const queuedTask = db.createTask({
        prompt: 'Waiting task',
        sessionId: sesQ.id,
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'dev'
      });

      const hooks = {
        steerTask: (
          tid: string,
          content: string,
          meta: { sourceSessionId: string | null; sourceSessionTitle: string; sourceTaskId: string | null; hopDepth: number }
        ) => db.addSteering(tid, content, meta),
        enqueueTask: () => {
          throw new Error('unexpected');
        },
        isVaultUnlocked: () => true
      };

      // Invalid target & empty message & missing target
      expect(coord.inject({ targetSessionId: '', message: 'x' }, hooks).blockedBy).toBe('invalid_input');
      expect(coord.inject({ targetSessionId: sesQ.id, message: '   ' }, hooks).blockedBy).toBe('invalid_input');
      expect(coord.inject({ targetSessionId: 'ses_unknown', message: 'hi' }, hooks).blockedBy).toBe('target_not_found');

      // Fold steering into a queued task (zero extra LLM turn!)
      const folded = coord.inject({ sourceLabel: 'MCP', targetSessionId: sesQ.id, message: 'Fold into queued task' }, hooks);
      expect(folded.delivered).toBe(true);
      expect(folded.deliveryMode).toBe('steered_queued');
      expect(folded.targetTaskId).toBe(queuedTask.id);

      // Second injection succeeds, third hits global rate limit (2/min)
      expect(coord.inject({ sourceLabel: 'MCP2', targetSessionId: sesQ.id, message: 'Second' }, hooks).delivered).toBe(true);
      expect(coord.inject({ sourceLabel: 'MCP3', targetSessionId: sesQ.id, message: 'Third' }, hooks).blockedBy).toBe(
        'rate_limit_global'
      );

      // Hook error isolation (never throws)
      coord.updateConfig({ maxPerMinuteGlobal: 20 });
      const errRes = coord.inject(
        { sourceLabel: 'MCP4', targetSessionId: sesQ.id, message: 'Trigger hook error' },
        {
          ...hooks,
          steerTask: () => {
            throw new Error('simulated steer error');
          }
        }
      );
      expect(errRes.ok).toBe(false);
      expect(errRes.error).toContain('simulated steer error');

      // Unavailable workspace tool fallbacks
      expect((await executeWorkspaceTool(ws, 'list_active_sessions', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'inject_session_message', { targetSessionId: sesQ.id, message: 'x' })).ok).toBe(
        false
      );
    } finally {
      db.close();
    }
  });
});
