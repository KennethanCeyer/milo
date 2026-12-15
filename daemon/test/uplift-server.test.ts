import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';
import { UpliftEdgeProcess, resolveUpliftServerBinary } from '../src/uplift-edge.js';

function httpRequest(opts: {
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
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers
          })
        );
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Milo uplift web server end-to-end integration', () => {
  it('resolves compiled uplift server binary and proxies live REST, OpenAPI, MCP, and SPA traffic to DaemonServer', async () => {
    const binPath = resolveUpliftServerBinary();
    expect(binPath).toBeTruthy();

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-uplift-edge-'));
    const spaDir = path.join(tmp, 'mobile-dist');
    fs.mkdirSync(path.join(spaDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(spaDir, 'index.html'), '<!doctype html><html><body>MILO_UPLIFT_SPA</body></html>');
    fs.writeFileSync(path.join(spaDir, 'assets', 'bundle.js'), 'window.__milo = true;');

    const fp = crypto.createHash('sha256').update('uplift-edge-client').digest('hex');
    const proxySecret = 'uplift-edge-secret-' + crypto.randomBytes(8).toString('hex');
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyUPLIFT_EDGE_TEST_KEY', [
      { label: 'iphone', fingerprint: fp }
    ]);
    const runtime = new RuntimeKeyVault(vault);
    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
    const provider: ModelProvider = {
      async *streamTurn() {
        yield { kind: 'text', text: 'Completed via uplift edge' };
      }
    };
    const runner = new AgentRunner({ workspace, provider });
    const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

    const backend = new DaemonServer({
      db,
      vault: runtime,
      workspace,
      queue,
      trustedProxySecret: proxySecret,
      staticDir: spaDir
    });
    const edge = new UpliftEdgeProcess();

    try {
      const backendBound = await backend.listen(0, '127.0.0.1');
      const edgeBound = await edge.start({
        binPath: binPath!,
        host: '127.0.0.1',
        port: 0,
        workers: 2,
        upstreamHost: '127.0.0.1',
        upstreamPort: backendBound.port,
        trustedProxySecret: proxySecret,
        staticDir: spaDir
      });
      expect(edgeBound.port).toBeGreaterThan(0);
      expect(edge.getPort()).toBe(edgeBound.port);

      // 1. Loopback /internal/health handled by uplift and verifying backend health
      const health = await httpRequest({ port: edgeBound.port, method: 'GET', path: '/internal/health' });
      expect(health.status).toBe(200);
      const healthJson = JSON.parse(health.text) as { status: string; server: string; staticOk: boolean; upstreamOk: boolean };
      expect(healthJson.status).toBe('ok');
      expect(healthJson.server).toBe('uplift');
      expect(healthJson.staticOk).toBe(true);
      expect(healthJson.upstreamOk).toBe(true);
      expect(health.headers['x-frame-options']).toBe('DENY');

      // 2. Unauthenticated request blocked at uplift edge
      const unauth = await httpRequest({ port: edgeBound.port, method: 'GET', path: '/api/status' });
      expect(unauth.status).toBe(403);

      const authHeaders = {
        'X-Proxy-Secret': proxySecret,
        'X-Client-Cert-Verify': 'SUCCESS',
        'X-Client-Cert-Fingerprint': fp,
        'X-Client-Cert-Cn': 'iphone',
        'X-Client-Unlock-Key': clientUnlockKeys['iphone']
      };

      // 3. Authenticated OpenAPI 3.1.0 served directly by uplift
      const oa = await httpRequest({ port: edgeBound.port, method: 'GET', path: '/openapi.json', headers: authHeaders });
      expect(oa.status).toBe(200);
      expect(JSON.parse(oa.text).openapi).toBe('3.1.0');

      // 4. Authenticated /api/status proxied cleanly through uplift to DaemonServer
      const status = await httpRequest({ port: edgeBound.port, method: 'GET', path: '/api/status', headers: authHeaders });
      expect(status.status).toBe(200);
      expect(JSON.parse(status.text).client.cn).toBe('iphone');

      // 5. Unlock vault and invoke MCP daemon_status through uplift
      const unlock = await httpRequest({ port: edgeBound.port, method: 'POST', path: '/api/vault/unlock', headers: authHeaders });
      expect(unlock.status).toBe(200);
      expect(JSON.parse(unlock.text).vault.unlocked).toBe(true);

      const mcp = await httpRequest({
        port: edgeBound.port,
        method: 'POST',
        path: '/mcp',
        headers: authHeaders,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'daemon_status', arguments: {} } }
      });
      expect(mcp.status).toBe(200);
      expect(mcp.text).toContain('unlocked');

      // 6. Zero-copy static mobile SPA + ETag 304 served directly by uplift
      const spa = await httpRequest({ port: edgeBound.port, method: 'GET', path: '/', headers: authHeaders });
      expect(spa.status).toBe(200);
      expect(spa.text).toContain('MILO_UPLIFT_SPA');
      expect(spa.headers['cache-control']).toBe('no-cache');
      const etag = String(spa.headers.etag ?? '');
      expect(etag.length).toBeGreaterThan(0);

      const notMod = await httpRequest({
        port: edgeBound.port,
        method: 'GET',
        path: '/',
        headers: { ...authHeaders, 'If-None-Match': etag }
      });
      expect(notMod.status).toBe(304);
    } finally {
      await edge.stop();
      await backend.close();
      await queue.beginGracefulDrain();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
