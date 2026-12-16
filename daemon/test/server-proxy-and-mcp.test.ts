import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgentRunner, GeminiModelProvider, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class MockGenAI {
      models = {
        async generateContentStream({ config }: { config: { toolConfig?: { includeServerSideToolInvocations: boolean } } }) {
          async function* gen() {
            if (config.toolConfig?.includeServerSideToolInvocations) {
              yield { candidates: [{ content: { parts: [{ toolCall: { toolType: 'GOOGLE_SEARCH_WEB' } }] } }] };
              yield { candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://webkit.org/', title: 'WebKit' } }] } }] };
            }
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      { text: 'Internal reasoning...', thought: true },
                      { text: 'Hello from Gemini' },
                      { functionCall: { name: 'list_files', args: {} } }
                    ]
                  }
                }
              ]
            };
          }
          return gen();
        }
      };
    }
  };
});

const FP = crypto.createHash('sha256').update('proxy-client').digest('hex');

function httpReq(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Proxy mTLS Server, SSE, MCP full tool suite, and GeminiModelProvider', () => {
  it('streams thoughts, text, and tool calls from GeminiModelProvider', async () => {
    const provider = new GeminiModelProvider();
    const ac = new AbortController();
    const chunks: StreamChunk[] = [];
    for await (const c of provider.streamTurn({
      apiKey: 'fake-key',
      liveSearch: true,
      model: 'gemini-4-neon',
      thinkingBudget: 0,
      systemInstruction: 'sys',
      history: [
        { role: 'user', text: 'hi' },
        { role: 'model', rawParts: [{ functionCall: { name: 'list_files', args: {} }, thoughtSignature: 'sig1' }] },
        { role: 'tool', functionResponses: [{ name: 'list_files', response: { ok: true } }] },
        { role: 'model', functionCall: { name: 'list_files', args: {}, thoughtSignature: 'sig2' } },
        { role: 'tool', functionResponse: { name: 'list_files', response: { ok: true } } }
      ],
      tools: [],
      signal: ac.signal
    })) {
      chunks.push(c);
    }
    expect(chunks.map((c) => c.kind)).toEqual(['search_start', 'tool_context', 'thought', 'text', 'function_call', 'search_result']);
    expect(chunks.at(-1)?.sources).toEqual([{ title: 'WebKit', url: 'https://webkit.org/' }]);
  });

  it('exercises all proxy mTLS endpoints, SSE stream, rate limits, error codes, and all 10 MCP tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-mtls-'));
    try {
      const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyPROXY_TEST_KEY_999', [
        { label: 'iphone', fingerprint: FP }
      ]);
      const runtime = new RuntimeKeyVault(vault);
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));

      let failNext = false;
      const provider: ModelProvider = {
        async *streamTurn(params): AsyncIterable<StreamChunk> {
          if (failNext) {
            failNext = false;
            throw new Error('Synthetic provider failure');
          }
          const last = params.history[params.history.length - 1]?.text ?? '';
          yield { kind: 'thought', text: `Thinking on ${last}` };
          yield { kind: 'text', text: `Reply to ${last}` };
        }
      };

      const runner = new AgentRunner({ workspace, provider });
      const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });
      const proxySecret = 'super-secret-proxy-token';
      const server = new DaemonServer({
        db,
        vault: runtime,
        workspace,
        queue,
        trustedProxySecret: proxySecret,
        rateLimitPerMinute: 100
      });

      const { port } = await server.listen(0, '127.0.0.1');
      const authHeaders = {
        'X-Proxy-Secret': proxySecret,
        'X-Client-Cert-Verify': 'SUCCESS',
        'X-Client-Cert-Fingerprint': FP,
        'X-Client-Cert-CN': 'iphone'
      };
      const unlockKey = clientUnlockKeys['iphone'];

      try {
        // Internal health check works from 127.0.0.1
        const health = await httpReq({ port, method: 'GET', path: '/internal/health' });
        expect(health.status).toBe(200);

        // Missing proxy secret -> 403
        const noAuth = await httpReq({ port, method: 'GET', path: '/api/status' });
        expect(noAuth.status).toBe(403);

        // Missing fingerprint & pem -> 403
        const missingCred = await httpReq({
          port,
          method: 'GET',
          path: '/api/status',
          headers: { 'X-Proxy-Secret': proxySecret, 'X-Client-Cert-Verify': 'SUCCESS' }
        });
        expect(missingCred.status).toBe(403);

        // Real X-Client-Cert-Pem verification path
        const { generateCA, generateClientCert } = await import('../src/crypto/pki.js');
        const tmpPem = fs.mkdtempSync(path.join(os.tmpdir(), 'pem-hdr-'));
        try {
          const pemCa = generateCA(path.join(tmpPem, 'ca'));
          const pemClient = generateClientCert(path.join(tmpPem, 'c'), pemCa.certPath, pemCa.keyPath, 'pem-user');
          const escapedPem = encodeURIComponent(fs.readFileSync(pemClient.certPath, 'utf8'));
          // Unauthorized cert PEM -> 403
          const pemUnauth = await httpReq({
            port,
            method: 'GET',
            path: '/api/status',
            headers: { 'X-Proxy-Secret': proxySecret, 'X-Client-Cert-Verify': 'SUCCESS', 'X-Client-Cert-Pem': escapedPem }
          });
          expect(pemUnauth.status).toBe(403);
        } finally {
          fs.rmSync(tmpPem, { recursive: true, force: true });
        }

        // Bad fingerprint -> 403
        const badFp = await httpReq({
          port,
          method: 'GET',
          path: '/api/status',
          headers: { ...authHeaders, 'X-Client-Cert-Fingerprint': 'invalid' }
        });
        expect(badFp.status).toBe(403);

        // Vault unlock missing header -> 400
        const unlockMissing = await httpReq({ port, method: 'POST', path: '/api/vault/unlock', headers: authHeaders });
        expect(unlockMissing.status).toBe(400);

        // Vault unlock + lock
        const unlockOk = await httpReq({
          port,
          method: 'POST',
          path: '/api/vault/unlock',
          headers: { ...authHeaders, 'X-Client-Unlock-Key': unlockKey }
        });
        expect(unlockOk.status).toBe(200);
        expect(JSON.parse(unlockOk.text).vault.unlocked).toBe(true);

        // SSE snapshot check
        const sseChunk = await new Promise<string>((resolve, reject) => {
          const req = http.get(
            { hostname: '127.0.0.1', port, path: '/api/events', headers: authHeaders },
            (res) => {
              res.once('data', (chunk) => {
                req.destroy();
                resolve(Buffer.from(chunk).toString('utf8'));
              });
            }
          );
          req.on('error', reject);
        });
        expect(sseChunk).toContain('event: snapshot');

        // Queue operations: GET list, POST, PATCH reorder, POST steer, DELETE, failed task
        const listRes = await httpReq({ port, method: 'GET', path: '/api/queue', headers: authHeaders });
        expect(listRes.status).toBe(200);

        // Projects & Sessions REST API full lifecycle
        workspace.makeDirectory('backend');
        workspace.writeTextFile('backend/notdir.txt', 'hi');
        expect(
          (await httpReq({ port, method: 'POST', path: '/api/projects', headers: authHeaders, body: { name: 'F', directory: 'backend/notdir.txt' } })).status
        ).toBe(400);
        expect(
          (await httpReq({ port, method: 'PATCH', path: '/api/sessions/ses_none', headers: authHeaders, body: { title: 'X' } })).status
        ).toBe(404);
        const badProj = await httpReq({
          port,
          method: 'POST',
          path: '/api/projects',
          headers: authHeaders,
          body: { name: 'Bad', directory: 'not-a-dir' }
        });
        expect(badProj.status).toBe(404);

        const createdProj = await httpReq({
          port,
          method: 'POST',
          path: '/api/projects',
          headers: authHeaders,
          body: { name: 'Backend', directory: 'backend' }
        });
        expect(createdProj.status).toBe(201);
        const projId = JSON.parse(createdProj.text).project.id;

        const createdProjAuto = await httpReq({
          port,
          method: 'POST',
          path: '/api/projects',
          headers: authHeaders,
          body: { name: 'AutoDir', directory: 'auto-sub', createIfMissing: true }
        });
        expect(createdProjAuto.status).toBe(201);
        const autoProjId = JSON.parse(createdProjAuto.text).project.id;

        expect((await httpReq({ port, method: 'GET', path: '/api/projects', headers: authHeaders })).status).toBe(200);
        const generalSesRes = await httpReq({ port, method: 'POST', path: '/api/sessions', headers: authHeaders, body: {} });
        expect(generalSesRes.status).toBe(201);
        expect(JSON.parse(generalSesRes.text).session.projectId).toBeNull();
        expect((await httpReq({ port, method: 'POST', path: '/api/sessions', headers: authHeaders, body: { projectId: 'prj_missing' } })).status).toBe(404);

        const createdSes = await httpReq({
          port,
          method: 'POST',
          path: '/api/sessions',
          headers: authHeaders,
          body: { projectId: projId }
        });
        expect(createdSes.status).toBe(201);
        const sesId = JSON.parse(createdSes.text).session.id;

        expect((await httpReq({ port, method: 'GET', path: '/api/sessions', headers: authHeaders })).status).toBe(200);
        expect(
          (await httpReq({ port, method: 'PATCH', path: `/api/sessions/${sesId}`, headers: authHeaders, body: { title: 'API Audit' } })).status
        ).toBe(200);

        const sesEnq = await httpReq({
          port,
          method: 'POST',
          path: '/api/queue',
          headers: { ...authHeaders, 'X-Client-Unlock-Key': unlockKey },
          body: { prompt: 'Check backend files', sessionId: sesId, attachments: [
            { name: 'notes.txt', data: Buffer.from('sample attachment').toString('base64') }
          ] }
        });
        expect(sesEnq.status).toBe(201);
        const file = JSON.parse(sesEnq.text).task.attachments[0];
        expect(file.path).toMatch(/^backend\/milo-uploads\//);
        expect(workspace.readTextFile(file.path).content).toBe('sample attachment');
        expect(file.data).toBeUndefined();
        const badFile = await httpReq({
          port, method: 'POST', path: '/api/queue', headers: authHeaders,
          body: { prompt: 'Check', sessionId: sesId, attachments: [{ name: '../outside.txt', data: 'YWJj' }] }
        });
        expect(badFile.status).toBe(400);
        await queue.waitForIdle();
        // Second turn in the same session exercises multi-turn priorTurns history + auto-title
        const sesEnq2 = await httpReq({
          port,
          method: 'POST',
          path: '/api/queue',
          headers: { ...authHeaders, 'X-Client-Unlock-Key': unlockKey },
          body: { prompt: 'Summarize previous turn', sessionId: sesId }
        });
        expect(sesEnq2.status).toBe(201);
        await queue.waitForIdle();
        const sesQueue = await httpReq({ port, method: 'GET', path: `/api/queue?sessionId=${sesId}`, headers: authHeaders });
        expect(JSON.parse(sesQueue.text).tasks).toHaveLength(2);

        expect((await httpReq({ port, method: 'DELETE', path: `/api/sessions/${sesId}`, headers: authHeaders })).status).toBe(200);
        expect((await httpReq({ port, method: 'DELETE', path: `/api/sessions/ses_none`, headers: authHeaders })).status).toBe(404);
        expect((await httpReq({ port, method: 'DELETE', path: `/api/projects/${autoProjId}`, headers: authHeaders })).status).toBe(200);
        expect((await httpReq({ port, method: 'DELETE', path: `/api/projects/prj_none`, headers: authHeaders })).status).toBe(404);

        // Lock vault so enqueued tasks wait in 'queued' for reorder/steer/delete testing
        await httpReq({ port, method: 'POST', path: '/api/vault/lock', headers: authHeaders });
        const tA = queue.enqueue({ prompt: 'Queued A', clientCn: 'iphone' });
        const tB = queue.enqueue({ prompt: 'Queued B', clientCn: 'iphone' });

        const reorderRes = await httpReq({
          port,
          method: 'PATCH',
          path: '/api/queue/reorder',
          headers: authHeaders,
          body: { orderedIds: [tB.id, tA.id] }
        });
        expect(reorderRes.status).toBe(200);

        const steerRes = await httpReq({
          port,
          method: 'POST',
          path: `/api/queue/${tB.id}/steer`,
          headers: authHeaders,
          body: { message: 'Keep it brief' }
        });
        expect(steerRes.status).toBe(201);

        const delRes = await httpReq({
          port,
          method: 'DELETE',
          path: `/api/queue/${tA.id}`,
          headers: authHeaders
        });
        expect(delRes.status).toBe(200);

        // Missing task -> 404
        const missingTask = await httpReq({ port, method: 'GET', path: '/api/queue/tsk_missing', headers: authHeaders });
        expect(missingTask.status).toBe(404);

        // Unlock triggers queued tB to run (including pre-queued steering)
        await httpReq({
          port,
          method: 'POST',
          path: '/api/vault/unlock',
          headers: { ...authHeaders, 'X-Client-Unlock-Key': unlockKey }
        });
        await queue.waitForIdle();
        // A stop button tapped just before completion must not delete the answer.
        expect((await httpReq({
          port, method: 'DELETE', path: `/api/queue/${tB.id}?cancelOnly=1`, headers: authHeaders
        })).status).toBe(409);
        expect(queue.getTaskDetail(tB.id)?.status).toBe('completed');

        // Failed task path
        failNext = true;
        const tFail = queue.enqueue({ prompt: 'Will fail', clientCn: 'iphone' });
        await queue.waitForIdle();
        expect(queue.getTaskDetail(tFail.id)?.status).toBe('failed');

        // Files API: mkdir, write, stat, search, read json, 416 range, delete, 404
        expect(
          (await httpReq({ port, method: 'POST', path: '/api/files/mkdir', headers: authHeaders, body: { path: 'sub' } })).status
        ).toBe(201);
        expect(
          (
            await httpReq({
              port,
              method: 'PUT',
              path: '/api/files/content',
              headers: authHeaders,
              body: { path: 'sub/note.md', content: '# Hi' }
            })
          ).status
        ).toBe(200);
        expect((await httpReq({ port, method: 'GET', path: '/api/files/stat?path=sub/note.md', headers: authHeaders })).status).toBe(200);
        expect((await httpReq({ port, method: 'GET', path: '/api/files?q=note', headers: authHeaders })).status).toBe(200);
        expect((await httpReq({ port, method: 'GET', path: '/api/files/content?path=sub/note.md', headers: authHeaders })).status).toBe(200);
        expect(
          (
            await httpReq({
              port,
              method: 'GET',
              path: '/api/files/content?path=sub/note.md&raw=1',
              headers: { ...authHeaders, Range: 'bytes=999-1000' }
            })
          ).status
        ).toBe(416);
        expect((await httpReq({ port, method: 'DELETE', path: '/api/files?path=sub/note.md', headers: authHeaders })).status).toBe(200);
        expect((await httpReq({ port, method: 'GET', path: '/api/files/stat?path=nope.txt', headers: authHeaders })).status).toBe(404);
        expect((await httpReq({ port, method: 'GET', path: '/api/unknown', headers: authHeaders })).status).toBe(404);

        // Exercise ALL MCP methods & tools directly via McpHandler + HTTP /mcp
        const mcp = new McpHandler({ queue, workspace, vault: runtime });
        const auth = { clientCn: 'iphone', fingerprint: FP, unlockKey };
        expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, auth)).toBeNull();
        expect((await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'ping' }, auth))?.result).toEqual({});
        expect((await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'unknown/method' }, auth))?.error?.code).toBe(-32601);

        const mcpNotifHttp = await httpReq({
          port,
          method: 'POST',
          path: '/mcp',
          headers: authHeaders,
          body: { jsonrpc: '2.0', method: 'notifications/initialized' }
        });
        expect(mcpNotifHttp.status).toBe(202);

        for (const [tool, args] of [
          ['daemon_status', {}],
          ['workspace_write_file', { path: 'mcp.txt', content: 'from mcp' }],
          ['workspace_list_files', { path: '' }],
          ['workspace_read_file', { path: 'mcp.txt' }],
          ['agent_list_queue', { limit: 10 }],
          ['agent_get_task', { taskId: tB.id }],
          ['agent_reorder_queue', { orderedIds: [] }]
        ] as Array<[string, Record<string, unknown>]>) {
          const r = await mcp.handle({ jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: args } }, auth);
          expect((r?.result as { isError: boolean }).isError).toBe(false);
        }

        // Lock vault, enqueue via MCP without unlock -> isError true
        runtime.lock();
        const mcpLocked = await mcp.handle(
          { jsonrpc: '2.0', id: 'lk', method: 'tools/call', params: { name: 'agent_enqueue_task', arguments: { prompt: 'x' } } },
          { clientCn: 'iphone', fingerprint: FP }
        );
        expect((mcpLocked?.result as { isError: boolean }).isError).toBe(true);

        // Steer & cancel via MCP
        const tC = queue.enqueue({ prompt: 'To steer and cancel', clientCn: 'iphone' });
        const steerMcp = await mcp.handle(
          { jsonrpc: '2.0', id: 'st', method: 'tools/call', params: { name: 'agent_steer_task', arguments: { taskId: tC.id, message: 'go fast' } } },
          auth
        );
        expect((steerMcp?.result as { isError: boolean }).isError).toBe(false);

        const cancelMcp = await mcp.handle(
          { jsonrpc: '2.0', id: 'cn', method: 'tools/call', params: { name: 'agent_cancel_task', arguments: { taskId: tC.id } } },
          auth
        );
        expect((cancelMcp?.result as { isError: boolean }).isError).toBe(false);

        const unknownMcp = await mcp.handle(
          { jsonrpc: '2.0', id: 'un', method: 'tools/call', params: { name: 'nope', arguments: {} } },
          auth
        );
        expect((unknownMcp?.result as { isError: boolean }).isError).toBe(true);

        // Queue validation edge cases + graceful drain
        expect(() => queue.enqueue({ prompt: '   ', clientCn: 'iphone' })).toThrow(/empty/);
        expect(() => queue.steer(tB.id, '   ')).toThrow(/empty/);
        expect(() => queue.steer('tsk_none', 'x')).toThrow(/not found/);
        expect(() => queue.steer(tB.id, 'already done')).toThrow(/Cannot steer/);
        expect(() => queue.deleteOrCancel('tsk_none')).toThrow(/not found/);

        await queue.beginGracefulDrain();
        expect(runtime.isUnlocked()).toBe(false);
      } finally {
        await server.close();
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('covers rate-limit 429, late steering, empty command, and missing task MCP error', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-cov-'));
    try {
      const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyBRANCH_TEST_KEY_999', [
        { label: 'iphone', fingerprint: FP }
      ]);
      const runtime = new RuntimeKeyVault(vault);
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));

      let turnNum = 0;
      const provider: ModelProvider = {
        async *streamTurn(): AsyncIterable<StreamChunk> {
          turnNum += 1;
          yield { kind: 'text', text: `Turn ${turnNum}` };
        }
      };

      const runner = new AgentRunner({ workspace, provider });
      const ac = new AbortController();
      let sentLateSteer = false;
      const applied: string[][] = [];
      await runner.runTask({
        prompt: 'Base prompt',
        apiKey: 'k',
        model: 'm',
        thinkingBudget: 100,
        signal: ac.signal,
        callbacks: {
          onThoughtDelta: () => {},
          onContentDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onFileRef: () => {},
          consumePendingSteerings: () => {
            if (!sentLateSteer && turnNum === 1) {
              sentLateSteer = true;
              return ['Follow-up late steering'];
            }
            return [];
          },
          onSteeringApplied: (s) => applied.push(s)
        }
      });
      expect(turnNum).toBe(2);
      expect(applied).toEqual([['Follow-up late steering']]);

      const queue = new QueueManager({ db, vault: runtime, runner });
      const mcp = new McpHandler({ queue, workspace, vault: runtime });
      const missingRes = await mcp.handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_get_task', arguments: { taskId: 'missing' } } },
        { clientCn: 'iphone', fingerprint: FP, unlockKey: clientUnlockKeys['iphone'] }
      );
      expect((missingRes?.result as { isError: boolean }).isError).toBe(true);

      // Exercise MCP optional argument branches & empty/default fallbacks
      const auth = { clientCn: 'iphone', fingerprint: FP, unlockKey: clientUnlockKeys['iphone'] };
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_list_queue', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(false);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workspace_list_files', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(false);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'agent_reorder_queue', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(false);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'agent_enqueue_task', arguments: { prompt: 'Model test', model: 'gemini-2.5-pro', thinkingBudget: 2048 } } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(false);
      await queue.waitForIdle();
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'workspace_read_file', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(true);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'workspace_write_file', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(true);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'agent_steer_task', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(true);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'agent_cancel_task', arguments: {} } }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(true);
      expect(
        ((await mcp.handle({ jsonrpc: '2.0', id: 10, method: 'tools/call' }, auth))
          ?.result as { isError: boolean }).isError
      ).toBe(true);

      // Tool error & empty command branches
      const { executeWorkspaceTool } = await import('../src/agent/runner.js');
      expect((await executeWorkspaceTool(workspace, 'run_command', { command: '   ' })).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'read_file', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'delete_file', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'edit_file', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(workspace, 'search_files', {})).ok).toBe(true);

      // Rate limit 429 & fallbackStaticDir + /internal/health check
      const emptyStatic = path.join(tmp, 'empty-static');
      const fallbackStatic = path.join(tmp, 'fallback-static');
      fs.mkdirSync(emptyStatic, { recursive: true });
      fs.mkdirSync(fallbackStatic, { recursive: true });
      fs.writeFileSync(path.join(fallbackStatic, 'index.html'), '<html>fallback-ok</html>');
      fs.writeFileSync(path.join(fallbackStatic, 'app.js.map'), '{"version":3,"file":"app.js","sources":[],"mappings":""}');

      const server = new DaemonServer({
        db,
        vault: runtime,
        workspace,
        queue,
        trustedProxySecret: 'sec',
        staticDir: emptyStatic,
        fallbackStaticDir: fallbackStatic,
        rateLimitPerMinute: 4
      });
      const { port } = await server.listen(0, '127.0.0.1');
      const headers = {
        'X-Proxy-Secret': 'sec',
        'X-Client-Cert-Verify': 'SUCCESS',
        'X-Client-Cert-Fingerprint': FP
      };
      try {
        const health = await httpReq({ port, method: 'GET', path: '/internal/health' });
        expect(health.status).toBe(200);
        expect(JSON.parse(health.text).usingFallbackStatic).toBe(true);
        const rootPage = await httpReq({ port, method: 'GET', path: '/', headers });
        expect(rootPage.status).toBe(200);
        expect(rootPage.text).toContain('fallback-ok');
        const etag = String(rootPage.headers.etag ?? '');
        expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
        const notModified = await httpReq({ port, method: 'GET', path: '/', headers: { ...headers, 'If-None-Match': etag } });
        expect(notModified.status).toBe(304);
        expect(notModified.text).toBe('');
        const mapAsset = await httpReq({ port, method: 'GET', path: '/app.js.map', headers });
        expect(mapAsset.status).toBe(200);
        expect(String(mapAsset.headers['content-type'] ?? '')).toContain('application/json');
        expect((await httpReq({ port, method: 'GET', path: '/api/status', headers })).status).toBe(200);
        expect((await httpReq({ port, method: 'GET', path: '/api/status', headers })).status).toBe(429);
      } finally {
        await server.close();
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
