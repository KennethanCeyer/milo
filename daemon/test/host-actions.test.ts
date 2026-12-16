import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgentRunner, executeWorkspaceTool } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { McpHandler } from '../src/mcp/handler.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';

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

describe('host_actions database, agent tools, REST API, and MCP', () => {
  it('supports CRUD, dedupe upsert, filtering, status transitions, and idempotent seed import', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-host-actions-db-'));
    const db = new DaemonDatabase(':memory:');
    try {
      const prj = db.createProject({ name: 'wrapup', directory: 'repos/wrapup' });
      const ses = db.createSession({ projectId: prj.id, title: 'Wrapup session' });
      const task = db.createTask({
        prompt: 'Deploy wrapup',
        model: 'gemini-4-neon',
        thinkingBudget: 2048,
        clientCn: 'dev',
        sessionId: ses.id
      });

      expect(() => db.upsertHostAction({ title: '  ', reason: 'r', instructions: 'i' })).toThrow(/title/i);
      expect(() => db.upsertHostAction({ title: 't', reason: '  ', instructions: 'i' })).toThrow(/reason/i);
      expect(() => db.upsertHostAction({ title: 't', reason: 'r', instructions: '  ' })).toThrow(/instructions/i);

      const first = db.upsertHostAction({
        dedupeKey: 'Wrapup GCS WIF!',
        sessionId: ses.id,
        taskId: task.id,
        project: 'wrapup',
        category: 'GCP-IAM',
        priority: 'high',
        title: 'Bind WIF for wrapup',
        reason: 'Sandbox lacks GCP IAM admin scope',
        instructions: 'Run gcloud iam binding on workstation',
        command: 'gcloud iam ...'
      });
      expect(first.id).toMatch(/^hst_/);
      expect(first.dedupeKey).toBe('wrapup-gcs-wif-');
      expect(first.sessionId).toBe(ses.id);
      expect(first.taskId).toBe(task.id);
      expect(first.category).toBe('gcp-iam');
      expect(first.priority).toBe('high');
      expect(first.status).toBe('pending');
      expect(db.countPendingHostActions()).toBe(1);

      const updatedViaDedupe = db.upsertHostAction({
        dedupeKey: 'Wrapup GCS WIF!',
        sessionId: 'ses_nonexistent',
        taskId: 'tsk_nonexistent',
        project: 'wrapup',
        category: 'gcp-iam',
        priority: 'critical',
        title: 'Bind WIF for wrapup (updated)',
        reason: 'Still blocked by 403',
        instructions: 'Run gcloud binding and trigger workflow',
        command: 'gcloud iam ... && gh workflow run'
      });
      expect(updatedViaDedupe.id).toBe(first.id);
      expect(updatedViaDedupe.priority).toBe('critical');
      expect(updatedViaDedupe.sessionId).toBe(ses.id);
      expect(updatedViaDedupe.taskId).toBe(task.id);

      const second = db.upsertHostAction({
        project: 'milo',
        category: 'cloudflare',
        priority: 'invalid-prio' as unknown as 'normal',
        title: 'Enable HSTS',
        reason: 'Cloudflare admin required',
        instructions: 'Enable HSTS in dashboard'
      });
      expect(second.priority).toBe('normal');
      expect(second.command).toBeNull();
      expect(db.countPendingHostActions()).toBe(2);

      expect(db.listHostActions({ status: 'pending', project: 'wrapup', category: 'gcp-iam', limit: 10 })).toHaveLength(1);
      expect(() => db.listHostActions({ status: 'bad' as unknown as 'pending' })).toThrow(/Invalid host action status/);

      const done = db.updateHostAction(first.id, {
        status: 'done',
        resolutionNote: 'Applied WIF binding',
        title: 'Bind WIF for wrapup (final)',
        command: null
      });
      expect(done?.status).toBe('done');
      expect(done?.resolutionNote).toBe('Applied WIF binding');
      expect(done?.resolvedAt).not.toBeNull();
      expect(done?.command).toBeNull();
      expect(db.countPendingHostActions()).toBe(1);

      const reopened = db.updateHostAction(first.id, { status: 'pending', priority: 'low', category: 'ops', project: 'wrapup' });
      expect(reopened?.status).toBe('pending');
      expect(reopened?.resolvedAt).toBeNull();
      expect(reopened?.resolutionNote).toBeNull();
      expect(db.updateHostAction('hst_missing', { status: 'done' })).toBeNull();

      // Seed import (missing file returns 0, valid seed imports only new dedupeKeys)
      expect(db.importHostActionsFromFile(path.join(tmp, 'missing.json'))).toBe(0);
      const seedPath = path.join(tmp, 'seed.json');
      fs.writeFileSync(
        seedPath,
        JSON.stringify({
          actions: [
            { invalid: true },
            {
              dedupeKey: 'Wrapup GCS WIF!',
              title: 'Should skip existing',
              reason: 'dup',
              instructions: 'dup'
            },
            {
              dedupeKey: 'new-seed-item',
              project: 'up',
              category: 'gcp-iam',
              priority: 'normal',
              title: 'Seeded host action',
              reason: 'Needs external host',
              instructions: 'Run command',
              command: 'echo seed'
            }
          ]
        })
      );
      expect(db.importHostActionsFromFile(seedPath)).toBe(1);
      expect(db.importHostActionsFromFile(seedPath)).toBe(0);

      expect(db.deleteHostAction(second.id)).toBe(true);
      expect(db.deleteHostAction('hst_missing')).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes record/list/update agent workspace tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-host-actions-tool-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const onChanged = vi.fn();
    try {
      const noDb = await executeWorkspaceTool(ws, 'record_host_action', { title: 't', reason: 'r', instructions: 'i' });
      expect(noDb.ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'list_host_actions', {})).ok).toBe(false);
      expect((await executeWorkspaceTool(ws, 'update_host_action', { id: 'hst_1', status: 'done' })).ok).toBe(false);

      const rec = await executeWorkspaceTool(
        ws,
        'record_host_action',
        {
          title: 'Setup WIF CD',
          reason: 'No IAM permission',
          instructions: 'Run ./scripts/setup-cd.sh',
          command: './scripts/setup-cd.sh',
          category: 'gcp-iam',
          priority: 'high',
          dedupeKey: 'milo-wif-cd'
        },
        undefined,
        { db, projectName: 'milo', onHostActionsChanged: onChanged }
      );
      expect(rec.ok).toBe(true);
      expect(rec.pendingCount).toBe(1);
      expect(onChanged).toHaveBeenCalledTimes(1);
      const id = (rec.action as { id: string }).id;

      const listed = await executeWorkspaceTool(ws, 'list_host_actions', { status: 'pending', project: 'milo' }, undefined, { db });
      expect(listed.ok).toBe(true);
      expect((listed.actions as unknown[]).length).toBe(1);

      const missingId = await executeWorkspaceTool(ws, 'update_host_action', { id: '', status: 'done' }, undefined, { db });
      expect(missingId.ok).toBe(false);

      const notFound = await executeWorkspaceTool(ws, 'update_host_action', { id: 'hst_missing', status: 'done' }, undefined, { db });
      expect(notFound.ok).toBe(false);

      const updated = await executeWorkspaceTool(
        ws,
        'update_host_action',
        { id, status: 'done', resolutionNote: 'Verified MILO_CD_ENABLED=true' },
        undefined,
        { db, onHostActionsChanged: onChanged }
      );
      expect(updated.ok).toBe(true);
      expect(updated.pendingCount).toBe(0);
      expect(onChanged).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('serves REST /api/host-actions and MCP host_actions_* tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-host-actions-srv-'));
    const ws = new WorkspaceManager(tmp);
    const db = new DaemonDatabase(':memory:');
    const fp = 'a'.repeat(64);
    const { vault: vaultFile, clientUnlockKeys } = createEncryptedVault('dummy-api-key-1234', [
      { label: 'operator-cli', fingerprint: fp }
    ]);
    const unlockKey = clientUnlockKeys['operator-cli'];
    const vaultPath = path.join(tmp, 'vault.json');
    fs.writeFileSync(vaultPath, JSON.stringify(vaultFile));
    const vault = RuntimeKeyVault.fromFile(vaultPath);
    const runner = new AgentRunner({ workspace: ws });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });
    const proxySecret = 'host-action-secret';
    const server = new DaemonServer({ db, vault, workspace: ws, queue, trustedProxySecret: proxySecret });

    try {
      const bound = await server.listen(0, '127.0.0.1');
      const headers = {
        'x-proxy-secret': proxySecret,
        'x-client-cert-verify': 'SUCCESS',
        'x-client-cert-fingerprint': fp,
        'x-client-cert-cn': 'operator-cli',
        'x-client-unlock-key': unlockKey
      };

      const created = await httpJson(bound.port, 'POST', '/api/host-actions', headers, {
        title: 'Enable Cloudflare HSTS',
        reason: 'Dashboard admin needed',
        instructions: 'Turn on HSTS in Cloudflare',
        project: 'wrapup',
        category: 'cloudflare',
        priority: 'high',
        dedupeKey: 'cf-hsts'
      });
      expect(created.status).toBe(201);
      expect(created.json.pendingCount).toBe(1);
      const id = (created.json.action as { id: string }).id;

      const statusRes = await httpJson(bound.port, 'GET', '/api/status', headers);
      expect(statusRes.status).toBe(200);
      expect(statusRes.json.pendingHostActions).toBe(1);

      const listRes = await httpJson(bound.port, 'GET', '/api/host-actions?status=pending&project=wrapup&category=cloudflare&limit=10', headers);
      expect(listRes.status).toBe(200);
      expect((listRes.json.actions as unknown[]).length).toBe(1);

      const patchRes = await httpJson(bound.port, 'PATCH', `/api/host-actions/${id}`, headers, {
        status: 'done',
        resolutionNote: 'Enabled in Cloudflare UI'
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.json.pendingCount).toBe(0);

      const patchMissing = await httpJson(bound.port, 'PATCH', '/api/host-actions/hst_missing', headers, { status: 'done' });
      expect(patchMissing.status).toBe(404);

      const mcpRec = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'host_actions_record',
          arguments: {
            title: 'MCP host action',
            reason: 'External tool',
            instructions: 'Do step 1',
            command: 'echo ok',
            project: 'milo',
            category: 'deploy',
            priority: 'normal',
            dedupeKey: 'mcp-item'
          }
        }
      });
      expect(mcpRec.status).toBe(200);
      const recPayload = JSON.parse(
        ((mcpRec.json.result as { content: Array<{ text: string }> }).content[0]).text
      ) as { action: { id: string }; pendingCount: number };
      expect(recPayload.pendingCount).toBe(1);

      const mcpList = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'host_actions_list', arguments: { status: 'pending' } }
      });
      expect(mcpList.status).toBe(200);
      const listPayload = JSON.parse(
        ((mcpList.json.result as { content: Array<{ text: string }> }).content[0]).text
      ) as { actions: unknown[]; pendingCount: number };
      expect(listPayload.actions).toHaveLength(1);

      const mcpUpd = await httpJson(bound.port, 'POST', '/mcp', headers, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'host_actions_update',
          arguments: { id: recPayload.action.id, status: 'dismissed', resolutionNote: 'No longer needed' }
        }
      });
      expect(mcpUpd.status).toBe(200);

      const delRes = await httpJson(bound.port, 'DELETE', `/api/host-actions/${id}`, headers);
      expect(delRes.status).toBe(200);
      const delMissing = await httpJson(bound.port, 'DELETE', '/api/host-actions/hst_missing', headers);
      expect(delMissing.status).toBe(404);

      // Verify MCP error path when constructed without db
      const noDbMcp = new McpHandler({ queue, workspace: ws, vault });
      const errResp = await noDbMcp.handle(
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'host_actions_list', arguments: {} } },
        { clientCn: 'cli', fingerprint: fp }
      );
      expect((errResp?.result as { isError: boolean }).isError).toBe(true);
    } finally {
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
