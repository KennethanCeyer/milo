import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { generateCA, generateClientCert, generateServerCert } from '../src/crypto/pki.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

function mtlsRequest(opts: {
  port: number;
  method: string;
  path: string;
  ca: Buffer;
  cert?: Buffer;
  key?: Buffer;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method,
        ca: opts.ca,
        cert: opts.cert,
        key: opts.key,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('DaemonServer TLS 1.3 mTLS, REST API, Files, Range Streaming, and MCP endpoint', () => {
  it('enforces mTLS, cert-bound decryption, queue lifecycle, file CRUD, and MCP tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'server-mtls-'));
    try {
      const ca = generateCA(path.join(tmp, 'ca'));
      const serverCert = generateServerCert(path.join(tmp, 'server'), ca.certPath, ca.keyPath, ['127.0.0.1', 'localhost']);
      const allowedClient = generateClientCert(path.join(tmp, 'clients'), ca.certPath, ca.keyPath, 'pc-mcp');
      const unallowedClient = generateClientCert(path.join(tmp, 'clients'), ca.certPath, ca.keyPath, 'rogue-client');

      const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyLIVE_MTLS_TEST_SECRET', [
        { label: 'pc-mcp', fingerprint: allowedClient.fingerprint }
      ]);

      const runtime = new RuntimeKeyVault(vault);
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const staticDir = path.join(tmp, 'static');
      fs.mkdirSync(staticDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');

      const provider: ModelProvider = {
        async *streamTurn(): AsyncIterable<StreamChunk> {
          yield { kind: 'thought', text: 'Analyzing request...' };
          yield { kind: 'text', text: 'Result referencing [demo.ts](workspace://demo.ts)' };
        }
      };

      const runner = new AgentRunner({ workspace, provider });
      const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: true });
      const server = new DaemonServer({
        db,
        vault: runtime,
        workspace,
        queue,
        staticDir,
        tls: {
          key: fs.readFileSync(serverCert.keyPath),
          cert: fs.readFileSync(serverCert.certPath),
          ca: fs.readFileSync(ca.certPath)
        }
      });

      const { port } = await server.listen(0, '127.0.0.1');
      const caBuf = fs.readFileSync(ca.certPath);
      const allowedCert = fs.readFileSync(allowedClient.certPath);
      const allowedKey = fs.readFileSync(allowedClient.keyPath);
      const rogueCert = fs.readFileSync(unallowedClient.certPath);
      const rogueKey = fs.readFileSync(unallowedClient.keyPath);
      const unlockKey = clientUnlockKeys['pc-mcp'];

      try {
        // 1. No client cert -> rejected at TLS handshake
        await expect(
          mtlsRequest({ port, method: 'GET', path: '/api/status', ca: caBuf })
        ).rejects.toThrow();

        // 2. Signed cert NOT in allowlist -> HTTP 403
        const rogueRes = await mtlsRequest({
          port,
          method: 'GET',
          path: '/api/status',
          ca: caBuf,
          cert: rogueCert,
          key: rogueKey
        });
        expect(rogueRes.status).toBe(403);

        // 3. Allowed client cert -> 200 status (vault initially locked)
        const statusRes = await mtlsRequest({
          port,
          method: 'GET',
          path: '/api/status',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey
        });
        expect(statusRes.status).toBe(200);
        expect(JSON.parse(statusRes.text).vault.unlocked).toBe(false);

        // 4. Enqueue WITHOUT unlock key -> 403
        const noUnlockRes = await mtlsRequest({
          port,
          method: 'POST',
          path: '/api/queue',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          body: { prompt: 'Hello' }
        });
        expect(noUnlockRes.status).toBe(403);

        // 5. Enqueue WITH valid unlock key -> 201 and runs to completion
        const enqRes = await mtlsRequest({
          port,
          method: 'POST',
          path: '/api/queue',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          headers: { 'X-Client-Unlock-Key': unlockKey },
          body: { prompt: 'Build demo' }
        });
        expect(enqRes.status).toBe(201);
        const taskId = JSON.parse(enqRes.text).task.id;
        await queue.waitForIdle();

        const detailRes = await mtlsRequest({
          port,
          method: 'GET',
          path: `/api/queue/${taskId}`,
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey
        });
        expect(detailRes.status).toBe(200);
        expect(JSON.parse(detailRes.text).task.status).toBe('completed');

        // 6. Files API + Range request
        const putFile = await mtlsRequest({
          port,
          method: 'PUT',
          path: '/api/files/content',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          body: { path: 'demo.ts', content: 'console.log("hi");\n' }
        });
        expect(putFile.status).toBe(200);

        const listFiles = await mtlsRequest({
          port,
          method: 'GET',
          path: '/api/files',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey
        });
        expect(JSON.parse(listFiles.text).entries.some((e: { name: string }) => e.name === 'demo.ts')).toBe(true);

        const readRange = await mtlsRequest({
          port,
          method: 'GET',
          path: '/api/files/content?path=demo.ts&raw=1',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          headers: { Range: 'bytes=0-6' }
        });
        expect(readRange.status).toBe(206);
        expect(readRange.text).toBe('console');

        // 7. MCP Streamable HTTP endpoint
        const mcpInit = await mtlsRequest({
          port,
          method: 'POST',
          path: '/mcp',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          body: { jsonrpc: '2.0', id: 1, method: 'initialize' }
        });
        expect(mcpInit.status).toBe(200);
        expect(JSON.parse(mcpInit.text).result.serverInfo.name).toBe('milo');

        const mcpList = await mtlsRequest({
          port,
          method: 'POST',
          path: '/mcp',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          body: { jsonrpc: '2.0', id: 2, method: 'tools/list' }
        });
        expect(JSON.parse(mcpList.text).result.tools.length).toBeGreaterThanOrEqual(10);

        const mcpCall = await mtlsRequest({
          port,
          method: 'POST',
          path: '/mcp',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey,
          headers: { 'X-Client-Unlock-Key': unlockKey },
          body: {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'agent_enqueue_task', arguments: { prompt: 'MCP dispatched task' } }
          }
        });
        expect(mcpCall.status).toBe(200);
        expect(JSON.parse(mcpCall.text).result.isError).toBe(false);
        await queue.waitForIdle();

        // 8. Static mobile index served over mTLS
        const indexRes = await mtlsRequest({
          port,
          method: 'GET',
          path: '/',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey
        });
        expect(indexRes.status).toBe(200);
        expect(indexRes.text).toContain('<html>');

        // 9. Audit log populated
        const auditRes = await mtlsRequest({
          port,
          method: 'GET',
          path: '/api/audit',
          ca: caBuf,
          cert: allowedCert,
          key: allowedKey
        });
        expect(JSON.parse(auditRes.text).logs.length).toBeGreaterThan(0);
      } finally {
        await server.close();
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
