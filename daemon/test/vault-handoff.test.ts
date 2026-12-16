import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentRunner, type ModelProvider } from '../dist/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../dist/crypto/vault.js';
import { DaemonDatabase } from '../dist/db/database.js';
import { WorkspaceManager } from '../dist/files/workspace.js';
import { QueueManager } from '../dist/queue/manager.js';
import { DaemonServer } from '../dist/server.js';

describe('Blue-Green RAM Vault Handoff (zero-lock slot cutover)', () => {
  it('seals and unseals live RAM DEK with AEAD and rejects wrong secrets or tampering', () => {
    const fp = crypto.createHash('sha256').update('handoff-client').digest('hex');
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyHANDOFF_UNIT_KEY_123456', [
      { label: 'iphone', fingerprint: fp }
    ]);
    const secret = crypto.randomBytes(24).toString('hex');

    const src = new RuntimeKeyVault(vault);
    expect(src.exportHandoffEnvelope(secret)).toBeNull();

    src.unlock(fp, clientUnlockKeys['iphone']);
    const envelope = src.exportHandoffEnvelope(secret);
    expect(envelope).not.toBeNull();
    expect(envelope?.version).toBe(1);

    // Wrong secret fails AEAD tag check
    const dstBad = new RuntimeKeyVault(vault);
    expect(() => dstBad.importHandoffEnvelope('wrong-secret-00000000000000', envelope!)).toThrow();
    expect(dstBad.isUnlocked()).toBe(false);

    // Tampered ciphertext fails AEAD tag check
    const tampered = {
      ...envelope!,
      encrypted: {
        ...envelope!.encrypted,
        ciphertext: Buffer.from('tampered-ciphertext').toString('base64')
      }
    };
    expect(() => dstBad.importHandoffEnvelope(secret, tampered)).toThrow();

    // Short secret rejected
    expect(() => src.exportHandoffEnvelope('short')).toThrow(/at least 16/);
    expect(() => dstBad.importHandoffEnvelope('short', envelope!)).toThrow(/at least 16/);

    // Valid import restores unlocked RAM state cleanly
    const dst = new RuntimeKeyVault(vault);
    expect(dst.isUnlocked()).toBe(false);
    expect(dst.importHandoffEnvelope(secret, envelope!)).toBe(true);
    expect(dst.isUnlocked()).toBe(true);
    expect(dst.getDecryptedKey()).toBe('AIzaSyHANDOFF_UNIT_KEY_123456');
    expect(dst.getStatus().unlockedBy).toBe('iphone');
  });

  it('transfers unlocked RAM Vault over loopback /internal/handoff/* and resumes queued tasks on standby slot', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-handoff-e2e-'));
    const fp = crypto.createHash('sha256').update('handoff-e2e-client').digest('hex');
    const proxySecret = crypto.randomBytes(24).toString('hex');
    const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyHANDOFF_E2E_KEY_789012', [
      { label: 'pc-mcp', fingerprint: fp }
    ]);

    const dbPath = path.join(tmp, 'daemon.sqlite');
    const wsDir = path.join(tmp, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });

    const provider: ModelProvider = {
      async *streamTurn() {
        yield { kind: 'text', text: 'Resumed after Blue-Green handoff!' };
      }
    };

    const db1 = new DaemonDatabase(dbPath);
    const vault1 = new RuntimeKeyVault(vault);
    vault1.unlock(fp, clientUnlockKeys['pc-mcp']);
    const queue1 = new QueueManager({
      db: db1,
      vault: vault1,
      runner: new AgentRunner({ workspace: new WorkspaceManager(wsDir), provider }),
      autoLockOnDrain: false
    });
    const srv1 = new DaemonServer({
      db: db1,
      vault: vault1,
      workspace: new WorkspaceManager(wsDir),
      queue: queue1,
      trustedProxySecret: proxySecret
    });

    const db2 = new DaemonDatabase(dbPath);
    const vault2 = new RuntimeKeyVault(vault);
    const queue2 = new QueueManager({
      db: db2,
      vault: vault2,
      runner: new AgentRunner({ workspace: new WorkspaceManager(wsDir), provider }),
      autoLockOnDrain: false
    });
    const srv2 = new DaemonServer({
      db: db2,
      vault: vault2,
      workspace: new WorkspaceManager(wsDir),
      queue: queue2,
      trustedProxySecret: proxySecret
    });

    try {
      const { port: p1 } = await srv1.listen(0, '127.0.0.1');
      const { port: p2 } = await srv2.listen(0, '127.0.0.1');

      // /internal/health advertises supportsVaultHandoff and vaultUnlocked
      const h1 = await (await fetch(`http://127.0.0.1:${p1}/internal/health`)).json() as Record<string, unknown>;
      expect(h1.supportsVaultHandoff).toBe(true);
      expect(h1.vaultUnlocked).toBe(true);

      // Missing or invalid proxy secret is rejected with 403
      const unauth = await fetch(`http://127.0.0.1:${p1}/internal/handoff/export`, { method: 'POST' });
      expect(unauth.status).toBe(403);
      const wrongAuth = await fetch(`http://127.0.0.1:${p1}/internal/handoff/export`, {
        method: 'POST',
        headers: { 'x-proxy-secret': 'wrong-secret' }
      });
      expect(wrongAuth.status).toBe(403);

      // Seed a queued task in SQLite while standby slot 2 is still locked
      const queuedTask = db2.createTask({
        prompt: 'Continue work after swap',
        model: 'gemini-4-neon',
        thinkingBudget: 1024,
        clientCn: 'pc-mcp'
      });
      expect(vault2.isUnlocked()).toBe(false);

      // Export from slot 1 and import into slot 2
      const expRes = await fetch(`http://127.0.0.1:${p1}/internal/handoff/export`, {
        method: 'POST',
        headers: { 'x-proxy-secret': proxySecret }
      });
      expect(expRes.status).toBe(200);
      const expBody = await expRes.json() as { unlocked: boolean; envelope: unknown };
      expect(expBody.unlocked).toBe(true);
      expect(expBody.envelope).toBeTruthy();

      // Empty envelope returns imported: false cleanly
      const emptyImp = await fetch(`http://127.0.0.1:${p2}/internal/handoff/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify({})
      });
      expect(emptyImp.status).toBe(200);
      expect(((await emptyImp.json()) as { imported: boolean }).imported).toBe(false);

      // Valid import unlocks slot 2 and automatically triggers worker to finish queuedTask
      const impRes = await fetch(`http://127.0.0.1:${p2}/internal/handoff/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-proxy-secret': proxySecret },
        body: JSON.stringify(expBody)
      });
      expect(impRes.status).toBe(200);
      const impBody = await impRes.json() as { imported: boolean; vault: { unlocked: boolean } };
      expect(impBody.imported).toBe(true);
      expect(impBody.vault.unlocked).toBe(true);

      // Wait briefly for queue2 to drain queuedTask automatically
      let status = 'queued';
      for (let i = 0; i < 40; i++) {
        status = db2.getTask(queuedTask.id)?.status ?? 'missing';
        if (status === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(status).toBe('completed');
    } finally {
      await srv1.close();
      await srv2.close();
      db1.close();
      db2.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
