import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MtlsMcpBridge } from '../src/bridge.js';
import { AgentRunner } from '../../daemon/src/agent/runner.js';
import { generateCA, generateClientCert, generateServerCert } from '../../daemon/src/crypto/pki.js';
import { createEncryptedVault, RuntimeKeyVault } from '../../daemon/src/crypto/vault.js';
import { mintDeviceToken } from '../../daemon/src/crypto/webauthn.js';
import { DaemonDatabase } from '../../daemon/src/db/database.js';
import { WorkspaceManager } from '../../daemon/src/files/workspace.js';
import { QueueManager } from '../../daemon/src/queue/manager.js';
import { DaemonServer } from '../../daemon/src/server.js';

describe('MtlsMcpBridge', () => {
  it('forwards stdio JSON-RPC over TLS 1.3 mTLS to DaemonServer and handles notifications and errors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-test-'));
    try {
      const ca = generateCA(path.join(tmp, 'ca'));
      const serverCert = generateServerCert(path.join(tmp, 'server'), ca.certPath, ca.keyPath, ['127.0.0.1', 'localhost']);
      const pcClient = generateClientCert(path.join(tmp, 'clients'), ca.certPath, ca.keyPath, 'pc-mcp');

      const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyBRIDGE_TEST_SECRET', [
        { label: 'pc-mcp', fingerprint: pcClient.fingerprint }
      ]);
      const unlockPath = path.join(tmp, 'clients', 'pc-mcp.unlock');
      fs.writeFileSync(unlockPath, clientUnlockKeys['pc-mcp']);

      const runtime = new RuntimeKeyVault(vault);
      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const runner = new AgentRunner({
        workspace,
        provider: {
          async *streamTurn() {
            yield { kind: 'text', text: 'Bridge ok' };
          }
        }
      });
      const queue = new QueueManager({ db, vault: runtime, runner });
      const server = new DaemonServer({
        db,
        vault: runtime,
        workspace,
        queue,
        tls: {
          key: fs.readFileSync(serverCert.keyPath),
          cert: fs.readFileSync(serverCert.certPath),
          ca: fs.readFileSync(ca.certPath)
        }
      });

      const { port } = await server.listen(0, '127.0.0.1');

      try {
        const originSes = db.createSession({ projectId: null, title: 'Bridge Origin' });
        const bridge = new MtlsMcpBridge({
          serverUrl: `https://127.0.0.1:${port}`,
          caCertPath: ca.certPath,
          clientCertPath: pcClient.certPath,
          clientKeyPath: pcClient.keyPath,
          unlockKeyPath: unlockPath,
          twoFactorToken: 'm2fa_test.n.m',
          twoFactorCode: '123456',
          sessionId: originSes.id
        });

        // Direct forward
        const init = await bridge.forward({ jsonrpc: '2.0', id: 1, method: 'initialize' });
        expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('milo');

        // Session branch & cross-session inject over MCP using X-Milo-Session-Id provenance
        const branchCall = await bridge.forward({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'session_branch', arguments: { sessionId: originSes.id, title: 'Bridge Branch' } }
        });
        const branchPayload = JSON.parse(((branchCall?.result as { content: Array<{ text: string }> }).content[0]).text) as {
          session: { id: string; parentSessionId: string };
        };
        expect(branchPayload.session.parentSessionId).toBe(originSes.id);

        const injectCall = await bridge.forward({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'session_inject_message',
            arguments: { targetSessionId: branchPayload.session.id, message: 'Hello from bridge origin' }
          }
        });
        const injectPayload = JSON.parse(((injectCall?.result as { content: Array<{ text: string }> }).content[0]).text) as {
          ok: boolean;
          delivered: boolean;
          deliveryMode: string;
        };
        expect(injectPayload.ok).toBe(true);
        expect(injectPayload.delivered).toBe(true);
        expect(injectPayload.deliveryMode).toBe('enqueued_task');
        await queue.waitForIdle();

        // 202 notification returns null
        const notif = await bridge.forward({ jsonrpc: '2.0', method: 'notifications/initialized' });
        expect(notif).toBeNull();

        // Stdio JSON-RPC roundtrip + parse error + empty line
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: string[] = [];
        output.on('data', (chunk) => {
          for (const l of chunk.toString('utf8').split('\n')) {
            if (l.trim()) lines.push(l.trim());
          }
        });

        const rl = bridge.attachStdio(input, output);
        input.write('\n');
        input.write('{bad json\n');
        input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
        input.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'daemon_status', arguments: {} }
          })}\n`
        );

        await new Promise((r) => setTimeout(r, 250));
        rl.close();
        input.end();

        expect(lines.length).toBe(3);
        expect(JSON.parse(lines[0]).error.code).toBe(-32700);
        expect(JSON.parse(lines[1]).result.tools.length).toBeGreaterThanOrEqual(10);
        expect(JSON.parse(lines[2]).result.isError).toBe(false);

        // Revoked client causes HTTP 403 -> bridge reports JSON-RPC error
        runtime.revokeClient(pcClient.fingerprint);
        await expect(bridge.forward({ jsonrpc: '2.0', id: 4, method: 'ping' })).rejects.toThrow(/HTTP 403/);

        const input2 = new PassThrough();
        const output2 = new PassThrough();
        const errLines: string[] = [];
        output2.on('data', (c) => {
          for (const l of c.toString('utf8').split('\n')) if (l.trim()) errLines.push(l.trim());
        });
        const rl2 = bridge.attachStdio(input2, output2);
        input2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' })}\n`);
        input2.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n`);
        await new Promise((r) => setTimeout(r, 150));
        rl2.close();
        expect(JSON.parse(errLines[0]).error.code).toBe(-32000);
        expect(JSON.parse(errLines[1]).id).toBeNull();
      } finally {
        await server.close();
        db.close();
      }

      // Invalid JSON response branch
      const https = await import('node:https');
      const rawServer = https.createServer(
        {
          key: fs.readFileSync(serverCert.keyPath),
          cert: fs.readFileSync(serverCert.certPath),
          ca: fs.readFileSync(ca.certPath),
          requestCert: true,
          rejectUnauthorized: true
        },
        (_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('not-json');
        }
      );
      await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', r));
      const rawPort = (rawServer.address() as { port: number }).port;
      try {
        const badBridge = new MtlsMcpBridge({
          serverUrl: `https://127.0.0.1:${rawPort}`,
          caCertPath: ca.certPath,
          clientCertPath: pcClient.certPath,
          clientKeyPath: pcClient.keyPath,
          unlockKeyPath: unlockPath
        });
        await expect(badBridge.forward({ jsonrpc: '2.0', id: 1, method: 'ping' })).rejects.toThrow(/Invalid JSON/);

        // Exercise default port (443) and non-Error rejection formatting in attachStdio
        const defaultPortBridge = new MtlsMcpBridge({
          serverUrl: 'https://127.0.0.1',
          caCertPath: ca.certPath,
          clientCertPath: pcClient.certPath,
          clientKeyPath: pcClient.keyPath,
          unlockKeyPath: unlockPath
        });
        await expect(defaultPortBridge.forward({ jsonrpc: '2.0', id: 5, method: 'ping' })).rejects.toThrow();

        const origForward = badBridge.forward.bind(badBridge);
        badBridge.forward = () => Promise.reject('string-failure');
        const inp3 = new PassThrough();
        const out3 = new PassThrough();
        const errOut3: string[] = [];
        out3.on('data', (c) => {
          for (const l of c.toString('utf8').split('\n')) if (l.trim()) errOut3.push(l.trim());
        });
        const rl3 = badBridge.attachStdio(inp3, out3);
        inp3.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
        await new Promise((r) => setTimeout(r, 80));
        rl3.close();
        expect(JSON.parse(errOut3[0]).error.message).toBe('string-failure');
        badBridge.forward = origForward;
      } finally {
        await new Promise<void>((r) => rawServer.close(() => r()));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('forwards JSON-RPC in zero-.p12 Bearer Device Token mode with optional X-Client-Unlock-Key', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-token-'));
    try {
      const legacyFp = crypto.randomBytes(32).toString('hex');
      const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyTOKEN_BRIDGE_SECRET', [
        { label: 'legacy', fingerprint: legacyFp }
      ]);
      const runtime = new RuntimeKeyVault(vault);
      runtime.unlock(legacyFp, clientUnlockKeys.legacy);

      const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
      const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
      const runner = new AgentRunner({
        workspace,
        provider: {
          async *streamTurn() {
            yield { kind: 'text', text: 'Token bridge ok' };
          }
        }
      });
      const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

      const minted = mintDeviceToken();
      db.createDeviceToken({
        id: minted.id,
        label: 'pc-mcp-token',
        tokenHash: minted.tokenHash,
        scopes: ['mcp:read', 'mcp:write', 'vault:unlock'],
        createdBy: 'mtls:test'
      });
      const rawUnlock = crypto.randomBytes(32);
      runtime.enrollV2Principal({
        id: `token:${minted.id}`,
        kind: 'device_token',
        label: 'pc-mcp-token',
        secretMaterial: rawUnlock
      });
      const unlockKeyStr = rawUnlock.toString('base64url');
      runtime.lock();

      const tokenFile = path.join(tmp, 'token');
      const unlockFile = path.join(tmp, 'unlock.key');
      fs.writeFileSync(tokenFile, minted.rawToken, { mode: 0o600 });
      fs.writeFileSync(unlockFile, unlockKeyStr, { mode: 0o600 });

      const server = new DaemonServer({ db, vault: runtime, workspace, queue });
      const { port } = await server.listen(0, '127.0.0.1');

      try {
        expect(() => new MtlsMcpBridge({ serverUrl: `http://127.0.0.1:${port}` })).toThrow(/requires either/);

        const bridge = new MtlsMcpBridge({
          serverUrl: `http://127.0.0.1:${port}`,
          tokenFilePath: tokenFile,
          unlockKeyPath: unlockFile
        });
        expect(bridge.getAuthMode()).toBe('token');

        const list = await bridge.forward({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        expect(((list?.result as { tools: unknown[] }).tools).length).toBeGreaterThanOrEqual(10);

        // Calling agent_enqueue_task with locked vault automatically unlocks via X-Client-Unlock-Key!
        const enq = await bridge.forward({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'agent_enqueue_task', arguments: { prompt: 'hello from bearer token' } }
        });
        expect((enq?.result as { isError: boolean }).isError).toBe(false);
        expect(runtime.isUnlocked()).toBe(true);

        // Direct deviceToken + raw unlockKey (without tokenFilePath/unlockKeyPath)
        const directTokenBridge = new MtlsMcpBridge({
          serverUrl: `http://127.0.0.1:${port}`,
          deviceToken: minted.rawToken,
          unlockKey: unlockKeyStr
        });
        expect(directTokenBridge.getAuthMode()).toBe('token');
        const pingDirect = await directTokenBridge.forward({ jsonrpc: '2.0', id: 20, method: 'ping' });
        expect(pingDirect?.result).toEqual({});

        // Token mode over HTTPS with optional caCertPath
        const ca = generateCA(path.join(tmp, 'ca'));
        const tlsSrvCert = generateServerCert(path.join(tmp, 'tls-srv'), ca.certPath, ca.keyPath, ['127.0.0.1']);
        const https = await import('node:https');
        const httpsEcho = https.createServer(
          { key: fs.readFileSync(tlsSrvCert.keyPath), cert: fs.readFileSync(tlsSrvCert.certPath) },
          (req, res) => {
            expect(req.headers.authorization).toBe(`Bearer ${minted.rawToken}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 21, result: { ok: true } }));
          }
        );
        await new Promise<void>((r) => httpsEcho.listen(0, '127.0.0.1', r));
        const httpsPort = (httpsEcho.address() as { port: number }).port;
        try {
          const httpsTokenBridge = new MtlsMcpBridge({
            serverUrl: `https://127.0.0.1:${httpsPort}`,
            deviceToken: minted.rawToken,
            caCertPath: ca.certPath
          });
          const respHttps = await httpsTokenBridge.forward({ jsonrpc: '2.0', id: 21, method: 'ping' });
          expect((respHttps?.result as { ok: boolean }).ok).toBe(true);
        } finally {
          await new Promise<void>((r) => httpsEcho.close(() => r()));
        }

        // Revoking token causes 401
        db.revokeDeviceToken(minted.id);
        await expect(bridge.forward({ jsonrpc: '2.0', id: 3, method: 'ping' })).rejects.toThrow(/HTTP 401/);
      } finally {
        await server.close();
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
