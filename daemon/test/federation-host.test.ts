import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import {
  buildFederationSummary,
  formatPeerDisplayName,
  inferHostOsFromName,
  normalizeExecutionHost,
  normalizeHostOs,
  normalizePeerStatus,
  parseFederationAuditPeers,
  resolveDefaultLocalHost
} from '../src/federation.up';
import { DaemonDatabase } from '../src/db/database.up';
import { WorkspaceManager } from '../src/files/workspace.up';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.up';
import { AgentRunner } from '../src/agent/runner.up';
import { QueueManager } from '../src/queue/manager.up';
import { DaemonServer } from '../src/server.up';

function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Federation execution host model and normalization', () => {
  it('infers and normalizes OS values across windows, macos, linux, and cloud', () => {
    expect(inferHostOsFromName('Windows Workstation')).toBe('windows');
    expect(inferHostOsFromName('mac-studio-m4')).toBe('macos');
    expect(inferHostOsFromName('gcp-cloud-vm')).toBe('cloud');
    expect(inferHostOsFromName('ubuntu-gpu-node')).toBe('linux');
    expect(inferHostOsFromName('mystery-box')).toBeNull();
    expect(inferHostOsFromName(null)).toBeNull();

    expect(normalizeHostOs('win32', 'federated')).toBe('windows');
    expect(normalizeHostOs('Darwin', 'federated')).toBe('macos');
    expect(normalizeHostOs('Ubuntu', 'federated')).toBe('linux');
    expect(normalizeHostOs('gcp', 'local')).toBe('cloud');
    expect(normalizeHostOs(undefined, 'local')).toBe('cloud');
    expect(normalizeHostOs(undefined, 'federated', 'my-mac-mini')).toBe('macos');
    expect(normalizeHostOs(undefined, 'federated', 'unknown-node')).toBe('linux');

    expect(normalizePeerStatus('online')).toBe('online');
    expect(normalizePeerStatus('idle')).toBe('idle');
    expect(normalizePeerStatus('offline')).toBe('offline');
    expect(normalizePeerStatus('bogus')).toBe('online');

    expect(formatPeerDisplayName('mac-studio')).toBe('Mac Studio');
    expect(formatPeerDisplayName('win-pc-01')).toBe('Windows PC 01');
    expect(formatPeerDisplayName('wsl2-gpu-vm')).toBe('WSL2 GPU VM');
    expect(formatPeerDisplayName('---')).toBe('Remote Node');
  });

  it('normalizes local defaults and federated targets cleanly', () => {
    const localDefault = normalizeExecutionHost();
    expect(localDefault).toEqual({
      executionTarget: 'local',
      hostName: 'Cloud VM',
      hostOs: 'cloud',
      peerId: null
    });

    const localLinux = normalizeExecutionHost({
      executionTarget: 'local',
      hostName: 'Primary Linux VM',
      hostOs: 'linux'
    });
    expect(localLinux).toEqual({
      executionTarget: 'local',
      hostName: 'Primary Linux VM',
      hostOs: 'linux',
      peerId: null
    });

    const fedByPeer = normalizeExecutionHost({
      peerId: 'win-workstation'
    });
    expect(fedByPeer).toEqual({
      executionTarget: 'federated',
      hostName: 'Windows Workstation',
      hostOs: 'windows',
      peerId: 'win-workstation'
    });

    const fedExplicit = normalizeExecutionHost({
      executionTarget: 'federated',
      hostName: 'Mac Studio',
      hostOs: 'macos',
      peerId: 'mac-studio'
    });
    expect(fedExplicit).toEqual({
      executionTarget: 'federated',
      hostName: 'Mac Studio',
      hostOs: 'macos',
      peerId: 'mac-studio'
    });

    const fedNoPeer = normalizeExecutionHost({
      executionTarget: 'federated',
      hostName: 'Build Box'
    });
    expect(fedNoPeer.executionTarget).toBe('federated');
    expect(fedNoPeer.peerId).toBe('build-box');
    expect(fedNoPeer.hostOs).toBe('linux');
  });

  it('respects MILO_HOST_NAME / MILO_HOST_OS / MILO_PEER_ID environment defaults', () => {
    const prevName = process.env.MILO_HOST_NAME;
    const prevOs = process.env.MILO_HOST_OS;
    const prevPeer = process.env.MILO_PEER_ID;
    try {
      process.env.MILO_HOST_NAME = 'GCP Seoul VM';
      process.env.MILO_HOST_OS = 'linux';
      process.env.MILO_PEER_ID = 'seoul-hub';
      expect(resolveDefaultLocalHost()).toEqual({
        hostName: 'GCP Seoul VM',
        hostOs: 'linux',
        peerId: 'seoul-hub'
      });
    } finally {
      if (prevName === undefined) delete process.env.MILO_HOST_NAME;
      else process.env.MILO_HOST_NAME = prevName;
      if (prevOs === undefined) delete process.env.MILO_HOST_OS;
      else process.env.MILO_HOST_OS = prevOs;
      if (prevPeer === undefined) delete process.env.MILO_PEER_ID;
      else process.env.MILO_PEER_ID = prevPeer;
    }
  });

  it('parses federation audit.jsonl peers safely and builds multi-node summaries', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-fed-audit-'));
    try {
      const missing = parseFederationAuditPeers(path.join(tmp, 'does-not-exist.jsonl'));
      expect(missing).toEqual([]);

      const auditFile = path.join(tmp, 'audit.jsonl');
      const now = Date.now();
      const recentIso = new Date(now - 30_000).toISOString();
      const idleIso = new Date(now - 30 * 60_000).toISOString();
      const staleIso = new Date(now - 3 * 60 * 60_000).toISOString();

      fs.writeFileSync(
        auditFile,
        [
          'not-json-line',
          '{invalid',
          JSON.stringify({ ts: recentIso, peer: 'mac-studio', event: 'connected', detail: 'os=Darwin arch=arm64 agents=["codex","claude"]' }),
          JSON.stringify({ ts: idleIso, peer: 'win-desktop', event: 'connected', detail: 'os=Windows arch=x86_64 agents=badjson' }),
          JSON.stringify({ ts: staleIso, peer: 'old-linux', event: 'connected', detail: 'os=Linux arch=x86_64' }),
          JSON.stringify({ ts: recentIso, event: 'missing_peer', detail: 'os=Linux' })
        ].join('\n')
      );

      const discovered = parseFederationAuditPeers(auditFile);
      expect(discovered.length).toBe(3);
      const mac = discovered.find((p) => p.peerId === 'mac-studio');
      expect(mac?.hostOs).toBe('macos');
      expect(mac?.agents).toEqual(['codex', 'claude']);

      const summary = buildFederationSummary({
        peers: [
          {
            peerId: 'win-desktop',
            hostName: 'Windows Workstation',
            hostOs: 'windows',
            status: 'online',
            arch: 'x86_64',
            agents: ['codex'],
            lastSeenAt: recentIso,
            createdAt: recentIso
          }
        ],
        tasks: [
          {
            status: 'running',
            executionTarget: 'federated',
            hostName: 'Windows Workstation',
            hostOs: 'windows',
            peerId: 'win-desktop',
            createdAt: recentIso
          },
          {
            status: 'queued',
            executionTarget: 'federated',
            hostName: 'Linux GPU',
            hostOs: 'linux',
            peerId: 'linux-gpu',
            createdAt: recentIso
          },
          {
            status: 'running',
            executionTarget: 'local',
            hostName: 'Cloud VM',
            hostOs: 'cloud',
            peerId: null,
            createdAt: recentIso
          },
          {
            status: 'queued',
            executionTarget: 'local',
            hostName: 'Cloud VM',
            hostOs: 'cloud',
            peerId: null,
            createdAt: recentIso
          }
        ],
        auditFilePath: auditFile,
        nowMs: now
      });

      expect(summary.activeLocalTasks).toBe(1);
      expect(summary.queuedLocalTasks).toBe(1);
      expect(summary.activeFederatedTasks).toBe(1);
      expect(summary.queuedFederatedTasks).toBe(1);
      expect(summary.nodes[0].isLocal).toBe(true);
      expect(summary.nodes[0].hostOs).toBe('cloud');

      const winNode = summary.nodes.find((n) => n.peerId === 'win-desktop');
      expect(winNode?.status).toBe('online');
      expect(winNode?.activeTasks).toBe(1);

      const gpuNode = summary.nodes.find((n) => n.peerId === 'linux-gpu');
      expect(gpuNode?.status).toBe('online');
      expect(gpuNode?.queuedTasks).toBe(1);

      const oldNode = summary.nodes.find((n) => n.peerId === 'old-linux');
      expect(oldNode?.status).toBe('offline');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Federation database persistence, REST API, SSE, and MCP', () => {
  let tmp: string;
  let db: DaemonDatabase;
  let server: DaemonServer;
  let port: number;
  let proxySecret: string;
  let fp: string;
  let unlockKey: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-fed-api-'));
    fp = crypto.createHash('sha256').update('fed-test-client').digest('hex');
    proxySecret = crypto.randomBytes(16).toString('hex');
    const created = createEncryptedVault('AIzaSyFEDERATION_TEST_KEY', [
      { label: 'iphone-fed', fingerprint: fp }
    ]);
    unlockKey = created.clientUnlockKeys['iphone-fed'];
    const vault = new RuntimeKeyVault(created.vault);
    db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const workspace = new WorkspaceManager(path.join(tmp, 'workspace'));
    const runner = new AgentRunner({
      workspace,
      provider: {
        async *streamTurn() {
          yield { kind: 'text', text: 'Done' };
        }
      }
    });
    const queue = new QueueManager({
      db,
      vault,
      runner,
      autoLockOnDrain: false
    });
    server = new DaemonServer({
      db,
      vault,
      workspace,
      queue,
      trustedProxySecret: proxySecret
    });
    const bound = await server.listen(0, '127.0.0.1');
    port = bound.port;
    headers = {
      'x-proxy-secret': proxySecret,
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'iphone-fed',
      'x-client-unlock-key': unlockKey
    };
  });

  afterEach(async () => {
    await server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('migrates legacy SQLite schemas cleanly and defaults existing tasks to local Cloud VM', () => {
    const legacyPath = path.join(tmp, 'legacy.sqlite');
    const raw = new DatabaseSync(legacyPath);
    raw.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, session_id TEXT, prompt TEXT NOT NULL, status TEXT NOT NULL, position INTEGER NOT NULL, model TEXT NOT NULL, thinking_budget INTEGER NOT NULL, client_cn TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, error TEXT);
      INSERT INTO sessions VALUES ('ses_old', NULL, 'Legacy session', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO tasks VALUES ('tsk_old', 'ses_old', 'Old prompt', 'completed', 1, 'gemini-4-neon', 4096, 'iphone', '2026-01-01T00:00:00Z', NULL, '2026-01-01T00:01:00Z', NULL);
    `);
    raw.close();

    const migrated = new DaemonDatabase(legacyPath);
    try {
      const task = migrated.getTask('tsk_old');
      expect(task?.executionTarget).toBe('local');
      expect(task?.hostName).toBe('Cloud VM');
      expect(task?.hostOs).toBe('cloud');
      expect(task?.peerId).toBeNull();

      const ses = migrated.getSession('ses_old');
      expect(ses?.executionTarget).toBe('local');
      expect(ses?.hostName).toBe('Cloud VM');
      expect(ses?.hostOs).toBe('cloud');
      expect(ses?.federatedActiveCount).toBe(0);
    } finally {
      migrated.close();
    }
  });

  it('supports federation peer heartbeat, removal, federated tasks, host updates, and SSE', async () => {
    // Heartbeat Windows and macOS peers
    const hbWin = await httpRequest(port, 'POST', '/api/federation/peers/heartbeat', headers, {
      peerId: 'win-workstation',
      hostName: 'Windows PC',
      hostOs: 'windows',
      status: 'online',
      arch: 'x86_64',
      agents: ['codex', 'claude']
    });
    expect(hbWin.status).toBe(200);
    expect((hbWin.json.peer as Record<string, unknown>).hostOs).toBe('windows');

    const hbMac = await httpRequest(port, 'POST', '/api/federation/peers/heartbeat', headers, {
      peerId: 'mac-studio',
      hostName: 'Mac Studio',
      hostOs: 'macos',
      status: 'idle',
      arch: 'arm64'
    });
    expect(hbMac.status).toBe(200);

    const fedRes = await httpRequest(port, 'GET', '/api/federation', headers);
    expect(fedRes.status).toBe(200);
    const fedSummary = fedRes.json.federation as { nodes: Array<{ peerId: string; hostOs: string }> };
    expect(fedSummary.nodes.map((n) => n.peerId)).toContain('win-workstation');
    expect(fedSummary.nodes.map((n) => n.peerId)).toContain('mac-studio');

    // Create a federated session and task (keep vault locked by creating directly in DB so task stays queued for inspection)
    const sesRes = await httpRequest(port, 'POST', '/api/sessions', headers, {
      title: 'Windows E2E Build',
      executionTarget: 'federated',
      hostName: 'Windows PC',
      hostOs: 'windows',
      peerId: 'win-workstation'
    });
    expect(sesRes.status).toBe(201);
    const ses = sesRes.json.session as Record<string, unknown>;
    expect(ses.executionTarget).toBe('federated');
    expect(ses.hostName).toBe('Windows PC');
    expect(ses.hostOs).toBe('windows');
    expect(ses.peerId).toBe('win-workstation');

    // Create task directly so it remains queued, then PATCH its execution host to Mac Studio
    const queuedTask = db.createTask({
      prompt: 'Run Playwright smoke test',
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'iphone-fed',
      sessionId: String(ses.id)
    });
    expect(queuedTask.executionTarget).toBe('federated');
    expect(queuedTask.hostOs).toBe('windows');
    expect(queuedTask.hostName).toBe('Windows PC');

    const patchHost = await httpRequest(port, 'PATCH', `/api/queue/${queuedTask.id}/host`, headers, {
      executionTarget: 'federated',
      hostName: 'Mac Studio',
      hostOs: 'macos',
      peerId: 'mac-studio'
    });
    expect(patchHost.status).toBe(200);
    expect((patchHost.json.task as Record<string, unknown>).hostName).toBe('Mac Studio');
    expect((patchHost.json.task as Record<string, unknown>).hostOs).toBe('macos');

    // Status and queue endpoints include federation summary
    const statusRes = await httpRequest(port, 'GET', '/api/status', headers);
    expect(statusRes.status).toBe(200);
    expect((statusRes.json.federation as { queuedFederatedTasks: number }).queuedFederatedTasks).toBe(1);

    const queueRes = await httpRequest(port, 'GET', '/api/queue', headers);
    expect(queueRes.status).toBe(200);
    expect((queueRes.json.federation as { nodes: unknown[] }).nodes.length).toBeGreaterThanOrEqual(3);

    // Delete peer and verify 404 on second delete
    const delOk = await httpRequest(port, 'DELETE', '/api/federation/peers/win-workstation', headers);
    expect(delOk.status).toBe(200);
    const delMissing = await httpRequest(port, 'DELETE', '/api/federation/peers/win-workstation', headers);
    expect(delMissing.status).toBe(404);

    // MCP federation tools
    const mcpReg = await httpRequest(port, 'POST', '/mcp', headers, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'federation_register_peer',
        arguments: {
          peerId: 'linux-ci',
          hostName: 'Linux CI Node',
          hostOs: 'linux',
          status: 'online',
          arch: 'x86_64',
          agents: ['claude']
        }
      }
    });
    expect(mcpReg.status).toBe(200);
    expect(mcpReg.text).toContain('Linux CI Node');

    const mcpStat = await httpRequest(port, 'POST', '/mcp', headers, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'federation_status', arguments: {} }
    });
    expect(mcpStat.status).toBe(200);
    expect(mcpStat.text).toContain('linux-ci');

    const mcpEnqueue = await httpRequest(port, 'POST', '/mcp', headers, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'agent_enqueue_task',
        arguments: {
          prompt: 'Build macOS binary',
          executionTarget: 'federated',
          hostName: 'Mac Studio',
          hostOs: 'macos',
          peerId: 'mac-studio'
        }
      }
    });
    expect(mcpEnqueue.status).toBe(200);
    expect(mcpEnqueue.text).toContain('Mac Studio');

    // Non-existent task host update returns 400/500 cleanly
    expect(db.updateTaskExecutionHost('tsk_missing', { executionTarget: 'local' })).toBeNull();
    expect(() => db.upsertFederationPeer({ peerId: '' })).toThrow('peerId is required');
  });
});
