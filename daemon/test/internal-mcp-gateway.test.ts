import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DaemonDatabase } from '../src/db/database.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import {
  AgentRunner,
  MAX_AGENT_ENQUEUES_PER_TASK,
  type ModelProvider,
  type StreamChunk
} from '../src/agent/runner.js';
import { QueueManager } from '../src/queue/manager.js';
import { INTERNAL_AGENT_MCP_TOOLS, McpHandler } from '../src/mcp/handler.js';
import { InternalMcpGateway } from '../src/mcp/internal-gateway.js';
import { buildCodexMcpConfig } from '../src/agent/codex.js';
import {
  buildClaudeMcpConfigJson,
  buildOpenCodeMcpConfigJson,
  runClaudeCode,
  runGeminiCli,
  runOpenCode
} from '../src/agent/cli-agents.js';
import { DaemonServer } from '../src/server.js';
import { mintDeviceToken } from '../src/crypto/webauthn.js';

function createTempSetup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-internal-mcp-'));
  const workspaceDir = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, 'repos', 'up.num'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'repos', 'up.ml'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'repos', 'milo'), { recursive: true });

  const workspace = new WorkspaceManager(workspaceDir);
  const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
  const devFp = 'a'.repeat(64);
  const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('fake-gemini-key', [
    { label: 'dev', fingerprint: devFp }
  ]);
  const clientKey = clientUnlockKeys['dev'];
  const vault = new RuntimeKeyVault(vaultFile);
  vault.unlock(devFp, clientKey);

  return { tmp, workspaceDir, workspace, db, vault, devFp, clientKey };
}

function postRaw(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; pathOverride?: string }
): Promise<{ status: number; text: string; json?: Record<string, unknown> }> {
  const u = new URL(urlStr);
  const body = opts.body ?? '';
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: opts.pathOverride ?? u.pathname,
        method: opts.method ?? 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          ...(opts.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | undefined;
          try {
            if (text.trim()) json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // non-JSON
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function rpcCall(url: string, token: string, payload: Record<string, unknown>) {
  return postRaw(url, {
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });
}

describe('Single-Writer Loopback InternalMcpGateway & CLI Agent MCP Wiring', () => {
  it('enforces loopback auth, payload guards, least-privilege tool allowlist, and full single-writer queue lifecycle over HTTP MCP', async () => {
    const { tmp, workspace, db, vault, devFp, clientKey } = createTempSetup();
    const slowProvider: ModelProvider = {
      async *streamTurn(params): AsyncGenerator<StreamChunk> {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          params.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        yield { kind: 'text', text: 'ok' };
      }
    };
    const runner = new AgentRunner({ workspace, provider: slowProvider });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
    const mcp = new McpHandler({ queue, workspace, vault, db });
    const gateway = new InternalMcpGateway({ mcp, db });

    try {
      // Cannot issue lease before start
      expect(gateway.getUrl()).toBeNull();
      expect(() => gateway.issueTaskLease({ taskId: 'tsk_pre' })).toThrow(/not started/i);

      const url = await gateway.start();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      // Idempotent start returns same URL
      expect(await gateway.start()).toBe(url);

      const projNum = db.createProject({ name: 'up.num', directory: 'repos/up.num' });
      const baseSession = db.createSession({ projectId: projNum.id, title: 'up.num main' });

      const lease = gateway.issueTaskLease({
        taskId: 'tsk_parent_self',
        sessionId: baseSession.id,
        clientCn: 'codex-agent',
        notifyFingerprint: 'fp_parent',
        model: 'gemini-4-neon',
        effort: 'high'
      });
      expect(gateway.getActiveLeaseCount()).toBe(1);

      // HTTP security & method/path/payload checks
      expect((await postRaw(url, { pathOverride: '/nope', headers: { Authorization: `Bearer ${lease.token}` }, body: '{}' })).status).toBe(404);
      expect((await postRaw(url, { method: 'GET', headers: { Authorization: `Bearer ${lease.token}` } })).status).toBe(405);
      expect((await postRaw(url, { body: '{}' })).status).toBe(401);
      expect((await postRaw(url, { headers: { Authorization: 'Basic abc' }, body: '{}' })).status).toBe(401);
      expect((await postRaw(url, { headers: { Authorization: 'Bearer ' }, body: '{}' })).status).toBe(401);
      expect((await postRaw(url, { headers: { Authorization: 'Bearer wrong-token' }, body: '{}' })).status).toBe(401);
      expect((await postRaw(url, { headers: { Authorization: `Bearer ${lease.token}` }, body: '   ' })).status).toBe(400);
      expect((await postRaw(url, { headers: { Authorization: `Bearer ${lease.token}` }, body: '{bad-json' })).status).toBe(400);
      expect((await postRaw(url, { headers: { Authorization: `Bearer ${lease.token}` }, body: '[]' })).status).toBe(400);
      expect(
        (await postRaw(url, { headers: { Authorization: `Bearer ${lease.token}` }, body: JSON.stringify({ big: 'x'.repeat(270_000) }) })).status
      ).toBe(413);

      // Standard MCP handshake
      const initRes = await rpcCall(url, lease.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      expect(initRes.status).toBe(200);
      expect((initRes.json?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('milo');

      const notifRes = await rpcCall(url, lease.token, { jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(notifRes.status).toBe(202);

      const pingRes = await rpcCall(url, lease.token, { jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(pingRes.status).toBe(200);

      // tools/list returns strictly INTERNAL_AGENT_MCP_TOOLS
      const listToolsRes = await rpcCall(url, lease.token, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
      const listedTools = ((listToolsRes.json?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(listedTools.length).toBe(INTERNAL_AGENT_MCP_TOOLS.size);
      expect(listedTools).toContain('agent_enqueue_task');
      expect(listedTools).toContain('agent_requeue_task');
      expect(listedTools).toContain('session_list');
      expect(listedTools).not.toContain('workspace_write_file');
      expect(listedTools).not.toContain('steam_trigger_deploy');

      // Forbidden tool call is denied
      const deniedRes = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'workspace_write_file', arguments: { path: 'x.txt', content: 'nope' } }
      });
      expect((deniedRes.json?.result as { isError: boolean }).isError).toBe(true);
      expect((deniedRes.json?.result as { content: Array<{ text: string }> }).content[0].text).toMatch(/not permitted/i);

      // Lock vault so enqueued tasks stay queued while testing queue mutations, then verify internal agent cannot unlock locked vault
      vault.lock();
      const lockedEnq = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'agent_enqueue_task', arguments: { prompt: '/goal should fail locked' } }
      });
      expect((lockedEnq.json?.result as { isError: boolean }).isError).toBe(true);
      expect((lockedEnq.json?.result as { content: Array<{ text: string }> }).content[0].text).toMatch(/cannot unlock/i);

      // Unlock vault (as happens in real daemon during active task)
      vault.unlock(devFp, clientKey);

      // session_create by projectDirectory auto-registers repos/up.ml
      const createMlSes = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'session_create',
          arguments: { projectDirectory: 'repos/up.ml', title: 'up.ml MCP session' }
        }
      });
      const mlSes = (JSON.parse((createMlSes.json?.result as { content: Array<{ text: string }> }).content[0].text) as { session: { id: string } }).session;
      expect(mlSes.id).toMatch(/^ses_/);

      // session_create by projectName (exact + partial + unknown)
      const createByName = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'session_create', arguments: { projectName: 'up.ml', title: 'up.ml second' } }
      });
      expect((createByName.json?.result as { isError: boolean }).isError).toBe(false);

      const badProj = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'session_create', arguments: { projectName: 'nonexistent-xyz' } }
      });
      expect((badProj.json?.result as { isError: boolean }).isError).toBe(true);

      // agent_enqueue_task defaulting to currentSessionId + inheriting parent model & effort
      const enqDefault = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'agent_enqueue_task',
          arguments: { prompt: '/goal Default current session task', clientRequestId: 'int-mcp-1' }
        }
      });
      const t1 = JSON.parse((enqDefault.json?.result as { content: Array<{ text: string }> }).content[0].text) as {
        id: string;
        sessionId: string;
        model: string;
        effort: string;
      };
      expect(t1.sessionId).toBe(baseSession.id);
      expect(t1.model).toBe('gemini-4-neon');
      expect(t1.effort).toBe('high');

      // Enqueue second task into same session (queued behind t1) using projectDirectory with auto-create session for repos/milo
      const enqMiloNoSes = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'agent_enqueue_task',
          arguments: { projectDirectory: 'repos/milo', createSessionIfMissing: false, prompt: '/goal fail' }
        }
      });
      expect((enqMiloNoSes.json?.result as { isError: boolean }).isError).toBe(true);

      const enqMiloAuto = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'agent_enqueue_task',
          arguments: { projectDirectory: 'repos/milo', sessionTitle: 'milo auto', prompt: '/goal milo auto task', effort: 'medium' }
        }
      });
      const tMilo = JSON.parse((enqMiloAuto.json?.result as { content: Array<{ text: string }> }).content[0].text) as {
        id: string;
        effort: string;
      };
      expect(tMilo.effort).toBe('medium');

      // Enqueue by project name ("up.num") into existing session
      const enqNum2 = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'agent_enqueue_task',
          arguments: { project: 'up.num', prompt: '/goal Second up.num task', effort: 'medium' }
        }
      });
      const t2 = JSON.parse((enqNum2.json?.result as { content: Array<{ text: string }> }).content[0].text) as {
        id: string;
        sessionId: string;
      };
      expect(t2.sessionId).toBe(baseSession.id);

      // agent_list_queue with project + status filters
      const listActive = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'agent_list_queue', arguments: { project: 'up.num', status: 'active', limit: 20 } }
      });
      const activeTasks = (JSON.parse((listActive.json?.result as { content: Array<{ text: string }> }).content[0].text) as { tasks: Array<{ id: string }> }).tasks;
      expect(activeTasks.length).toBeGreaterThanOrEqual(2);

      const listCompleted = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'agent_list_queue', arguments: { status: 'completed' } }
      });
      expect((JSON.parse((listCompleted.json?.result as { content: Array<{ text: string }> }).content[0].text) as { tasks: unknown[] }).tasks).toHaveLength(0);

      // agent_steer_task with clientRequestId
      const steerRes = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'agent_steer_task', arguments: { taskId: t2.id, message: 'Prioritize SIMD kernels', clientRequestId: 'steer-mcp-1' } }
      });
      expect((steerRes.json?.result as { isError: boolean }).isError).toBe(false);

      // Self-cancel and self-requeue guards
      const selfCancel = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'agent_cancel_task', arguments: { taskId: 'tsk_parent_self' } }
      });
      expect((selfCancel.json?.result as { isError: boolean }).isError).toBe(true);
      expect((selfCancel.json?.result as { content: Array<{ text: string }> }).content[0].text).toMatch(/Cannot cancel/i);

      const selfRequeue = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 17,
        method: 'tools/call',
        params: { name: 'agent_requeue_task', arguments: { taskId: 'tsk_parent_self', effort: 'high' } }
      });
      expect((selfRequeue.json?.result as { isError: boolean }).isError).toBe(true);

      // agent_requeue_task upgrades t2 from medium -> high
      const requeueRes = await rpcCall(url, lease.token, {
        jsonrpc: '2.0',
        id: 18,
        method: 'tools/call',
        params: { name: 'agent_requeue_task', arguments: { taskId: t2.id, effort: 'high', clientRequestId: 'requeue-t2-high' } }
      });
      const requeued = JSON.parse((requeueRes.json?.result as { content: Array<{ text: string }> }).content[0].text) as {
        cancelled: { action: string };
        task: { id: string; effort: string };
      };
      expect(requeued.cancelled.action).toBe('deleted');
      expect(requeued.task.effort).toBe('high');

      // Audit logs recorded internal_mcp calls
      const auditLogs = db.getAuditLogs(50);
      expect(auditLogs.some((a) => a.action === 'internal_mcp' && a.detail.includes('tsk_parent_self:agent_requeue_task'))).toBe(true);

      // Releasing lease revokes token immediately (idempotent release)
      lease.release();
      lease.release();
      expect(gateway.getActiveLeaseCount()).toBe(0);
      const afterRelease = await rpcCall(url, lease.token, { jsonrpc: '2.0', id: 19, method: 'ping' });
      expect(afterRelease.status).toBe(401);

      await queue.beginGracefulDrain(1000);
    } finally {
      await gateway.close();
      await gateway.close(); // idempotent close
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces MAX_AGENT_ENQUEUES_PER_TASK on internal MCP leases and integrates cleanly with QueueManager lease lifecycle', async () => {
    const { tmp, workspace, db, vault } = createTempSetup();
    let observedGatewayUrl = '';
    let observedActiveLeasesDuringRun = 0;

    const mcpAwareProvider: ModelProvider = {
      async *streamTurn(): AsyncGenerator<StreamChunk> {
        yield { kind: 'text', text: 'parent task completed' };
      }
    };
    const runner = new AgentRunner({ workspace, provider: mcpAwareProvider });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
    const mcp = new McpHandler({ queue, workspace, vault, db });
    const gateway = new InternalMcpGateway({ mcp, db });
    await gateway.start();
    queue.setInternalMcpGateway(gateway);

    const origRunTask = runner.runTask.bind(runner);
    runner.runTask = async (params) => {
      observedGatewayUrl = params.internalMcp?.url ?? '';
      observedActiveLeasesDuringRun = gateway.getActiveLeaseCount();
      // Simulate child agent calling internal MCP while task is executing
      if (params.internalMcp && params.prompt === 'trigger-parent') {
        const res = await rpcCall(params.internalMcp.url, params.internalMcp.token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'agent_enqueue_task',
            arguments: { prompt: 'child-from-internal-mcp', clientRequestId: 'child-via-gw-1' }
          }
        });
        expect(res.status).toBe(200);
        expect((res.json?.result as { isError: boolean }).isError).toBe(false);
      }
      return origRunTask(params);
    };

    try {
      const parentTask = queue.enqueue({ prompt: 'trigger-parent', clientCn: 'tester' });
      await queue.waitForIdle();

      expect(observedGatewayUrl).toBe(gateway.getUrl());
      expect(observedActiveLeasesDuringRun).toBe(1);
      // Lease MUST be released after task settles
      expect(gateway.getActiveLeaseCount()).toBe(0);

      const tasks = queue.listTasks(20);
      expect(tasks.some((t) => t.id === parentTask.id && t.status === 'completed')).toBe(true);
      expect(tasks.some((t) => t.prompt === 'child-from-internal-mcp' && t.status === 'completed')).toBe(true);

      // Verify per-task enqueue safety limit via McpHandler directly
      const overCounter = { count: MAX_AGENT_ENQUEUES_PER_TASK };
      const limitAuth = {
        clientCn: 'internal',
        fingerprint: 'fp',
        internalAgent: true,
        enqueuedCounter: overCounter
      };
      const limitEnq = (await mcp.handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_enqueue_task', arguments: { prompt: 'x' } } },
        limitAuth
      )) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(limitEnq.result.isError).toBe(true);
      expect(limitEnq.result.content[0].text).toMatch(/safety limit/i);

      const limitRequeue = (await mcp.handle(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_requeue_task', arguments: { taskId: parentTask.id } } },
        limitAuth
      )) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(limitRequeue.result.isError).toBe(true);
      expect(limitRequeue.result.content[0].text).toMatch(/safety limit/i);
    } finally {
      await gateway.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('wires internal MCP config into Codex, Claude Code, OpenCode, and Gemini CLI subprocesses and cleans up ephemeral files', async () => {
    const { tmp, workspace } = createTempSetup();
    const internalMcp = { url: 'http://127.0.0.1:43210/mcp', token: 'tok_secret_123' };

    // Pure builders
    expect(buildCodexMcpConfig(undefined)).toBe('');
    const codexToml = buildCodexMcpConfig(internalMcp);
    expect(codexToml).toContain('[mcp_servers.milo]');
    expect(codexToml).toContain('url = "http://127.0.0.1:43210/mcp"');
    expect(codexToml).toContain('bearer_token_env_var = "MILO_INTERNAL_MCP_TOKEN"');

    const claudeJson = JSON.parse(buildClaudeMcpConfigJson(internalMcp)) as {
      mcpServers: { milo: { type: string; url: string; headers: { Authorization: string } } };
    };
    expect(claudeJson.mcpServers.milo.type).toBe('http');
    expect(claudeJson.mcpServers.milo.url).toBe(internalMcp.url);
    expect(claudeJson.mcpServers.milo.headers.Authorization).toBe('Bearer tok_secret_123');

    const openCodeJson = JSON.parse(buildOpenCodeMcpConfigJson(internalMcp)) as {
      mcp: { milo: { type: string; url: string; headers: { Authorization: string } } };
    };
    expect(openCodeJson.mcp.milo.type).toBe('remote');
    expect(openCodeJson.mcp.milo.url).toBe(internalMcp.url);

    // Fake CLI scripts verifying runtime arguments & env wiring + temp file cleanup
    const binDir = path.join(tmp, 'fake-bins');
    fs.mkdirSync(binDir, { recursive: true });
    const capturedPath = path.join(tmp, 'captured.json');

    const fakeClaude = path.join(binDir, 'claude');
    fs.writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
const fs = require('node:fs');
const idx = process.argv.indexOf('--mcp-config');
const cfgPath = idx >= 0 ? process.argv[idx + 1] : null;
const cfgText = cfgPath && fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : null;
fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ cfgPath, cfgText }));
console.log(JSON.stringify({ type: 'result', result: 'claude-ok' }));
`,
      { mode: 0o755 }
    );

    const fakeOpenCode = path.join(binDir, 'opencode');
    fs.writeFileSync(
      fakeOpenCode,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  url: process.env.MILO_INTERNAL_MCP_URL,
  token: process.env.MILO_INTERNAL_MCP_TOKEN,
  cfg: process.env.OPENCODE_CONFIG_CONTENT
}));
console.log(JSON.stringify({ type: 'text', text: 'opencode-ok' }));
`,
      { mode: 0o755 }
    );

    const fakeGemini = path.join(binDir, 'gemini');
    fs.writeFileSync(
      fakeGemini,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  url: process.env.MILO_INTERNAL_MCP_URL,
  token: process.env.MILO_INTERNAL_MCP_TOKEN
}));
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'gemini-ok' }));
`,
      { mode: 0o755 }
    );

    const prevClaude = process.env.MILO_CLAUDE_BIN;
    const prevOpenCode = process.env.MILO_OPENCODE_BIN;
    const prevGemini = process.env.MILO_GEMINI_CLI_BIN;
    process.env.MILO_CLAUDE_BIN = fakeClaude;
    process.env.MILO_OPENCODE_BIN = fakeOpenCode;
    process.env.MILO_GEMINI_CLI_BIN = fakeGemini;

    const noopCallbacks = {
      onThoughtDelta: () => {},
      onContentDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onFileRef: () => {},
      consumePendingSteerings: () => [],
      onSteeringApplied: () => {}
    };

    try {
      await runClaudeCode(workspace, {
        prompt: 'hello',
        model: 'claude:claude-sonnet-4-6',
        thinkingBudget: 0,
        internalMcp,
        signal: new AbortController().signal,
        callbacks: noopCallbacks
      });
      const claudeCap = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as { cfgPath: string; cfgText: string };
      expect(claudeCap.cfgText).toContain('http://127.0.0.1:43210/mcp');
      // Ephemeral --mcp-config temp file MUST be deleted after completion
      expect(fs.existsSync(claudeCap.cfgPath)).toBe(false);

      await runOpenCode(workspace, {
        prompt: 'hello',
        model: 'opencode:openai/gpt-5',
        thinkingBudget: 0,
        internalMcp,
        signal: new AbortController().signal,
        callbacks: noopCallbacks
      });
      const ocCap = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as { url: string; token: string; cfg: string };
      expect(ocCap.url).toBe(internalMcp.url);
      expect(ocCap.token).toBe(internalMcp.token);
      expect(ocCap.cfg).toContain('Bearer tok_secret_123');

      await runGeminiCli(workspace, {
        prompt: 'hello',
        model: 'gemini-cli:gemini-2.5-pro',
        thinkingBudget: 0,
        internalMcp,
        signal: new AbortController().signal,
        callbacks: noopCallbacks
      });
      const gemCap = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as { url: string; token: string };
      expect(gemCap.url).toBe(internalMcp.url);
      expect(gemCap.token).toBe(internalMcp.token);
    } finally {
      if (prevClaude === undefined) delete process.env.MILO_CLAUDE_BIN; else process.env.MILO_CLAUDE_BIN = prevClaude;
      if (prevOpenCode === undefined) delete process.env.MILO_OPENCODE_BIN; else process.env.MILO_OPENCODE_BIN = prevOpenCode;
      if (prevGemini === undefined) delete process.env.MILO_GEMINI_CLI_BIN; else process.env.MILO_GEMINI_CLI_BIN = prevGemini;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('allows read-only MCP tokens to call session_list, host_actions_list, job_watches_list, and federation_status on DaemonServer while blocking writes', async () => {
    const { tmp, workspace, db, vault } = createTempSetup();
    const runner = new AgentRunner({
      workspace,
      provider: {
        async *streamTurn(): AsyncGenerator<StreamChunk> {
          yield { kind: 'text', text: 'ok' };
        }
      }
    });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
    const mcp = new McpHandler({ queue, workspace, vault, db });
    const server = new DaemonServer({
      db,
      vault,
      workspace,
      queue,
      mcp,
      trustedProxySecret: 'proxy-secret-ro-test'
    });
    const bound = await server.listen(0, '127.0.0.1');
    const url = `http://127.0.0.1:${bound.port}/mcp`;

    const issued = mintDeviceToken();
    db.createDeviceToken({
      id: issued.id,
      label: 'readonly-mcp',
      tokenHash: issued.tokenHash,
      scopes: ['mcp:read'],
      createdBy: 'tester'
    });

    try {
      for (const tool of ['session_list', 'host_actions_list', 'job_watches_list', 'federation_status']) {
        const res = await postRaw(url, {
          headers: {
            Authorization: `Bearer ${issued.rawToken}`,
            'X-Proxy-Secret': 'proxy-secret-ro-test'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: tool,
            method: 'tools/call',
            params: { name: tool, arguments: {} }
          })
        });
        expect(res.status, tool).toBe(200);
        expect((res.json?.result as { isError: boolean }).isError, tool).toBe(false);
      }

      // Write tool blocked with 403 for mcp:read-only token
      const writeRes = await postRaw(url, {
        headers: {
          Authorization: `Bearer ${issued.rawToken}`,
          'X-Proxy-Secret': 'proxy-secret-ro-test'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'write',
          method: 'tools/call',
          params: { name: 'agent_enqueue_task', arguments: { prompt: 'blocked' } }
        })
      });
      expect(writeRes.status).toBe(403);
    } finally {
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
