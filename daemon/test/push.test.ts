import { expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';
import { DaemonDatabase } from '../src/db/database.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { CompletionPush } from '../src/push.js';

it('scopes encrypted notifications to the requesting certificate, drops expired endpoints and omits chat text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-notify-'));
  const fingerprint = 'f'.repeat(64);
  const other = 'a'.repeat(64);
  const { vault } = createEncryptedVault('gemini-key', [{ label: 'phone', fingerprint }, { label: 'other', fingerprint: other }]);
  const runtime = new RuntimeKeyVault(vault);
  const db = new DaemonDatabase(':memory:');
  try {
    let didEncrypt = false;
    const send = vi.fn(async (sub, payload, opts) => {
      const encrypted = webpush.generateRequestDetails(sub, payload, opts);
      expect(encrypted.headers['Content-Encoding']).toBe('aes128gcm');
      expect(encrypted.body?.toString()).not.toContain('completed');
      didEncrypt = true;
      return { statusCode: 201, body: '', headers: {} };
    });
    const push = new CompletionPush(db, runtime, dir, 'https://milo.example', send);
    const keys = { p256dh: webpush.generateVAPIDKeys().publicKey, auth: crypto.randomBytes(16).toString('base64url') };
    const sub = { endpoint: 'https://web.push.apple.com/test', keys };
    expect(() => push.subscribe(fingerprint, { ...sub, endpoint: 'https://localhost/test' })).toThrow();
    expect(() => push.subscribe(fingerprint, { ...sub, endpoint: 'https://web.push.apple.com.example/test' })).toThrow();
    push.subscribe(fingerprint, sub);
    expect(push.info(fingerprint).subscribed).toBe(true);
    expect(push.info(other).subscribed).toBe(false);
    expect(push.info(fingerprint).publicKey).toEqual(new CompletionPush(db, runtime, dir, 'https://milo.example', send).info(other).publicKey);
    const input = { prompt: 'SECRET', model: 'codex', clientCn: 'phone', thinkingBudget: 4096 };
    const task = db.createTask({ ...input, notifyFingerprint: fingerprint });
    const unrelated = db.createTask({ ...input, notifyFingerprint: other });
    push.notify(unrelated.id, 'completed');
    push.notify(task.id, 'completed');
    await push.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(didEncrypt).toBe(true);
    expect(JSON.parse(send.mock.calls[0][1])).toEqual({ status: 'completed', taskId: task.id, sessionId: null });
    expect(runtime.isUnlocked()).toBe(false);
    send.mockRejectedValueOnce({ statusCode: 410 });
    push.notify(task.id, 'failed');
    await push.drain();
    expect(push.info(fingerprint).subscribed).toBe(false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
