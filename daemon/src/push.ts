import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import webpush, { type PushSubscription, type VapidKeys } from 'web-push';
import type { DaemonDatabase } from './db/database.js';
import type { RuntimeKeyVault } from './crypto/vault.js';

function validate(input: unknown): PushSubscription {
  const invalid = new Error('Invalid or unsupported push subscription.');
  const sub = input as PushSubscription;
  if (typeof sub?.endpoint !== 'string' || sub.endpoint.length > 4096) throw invalid;
  let url: URL;
  try { url = new URL(sub.endpoint); } catch { throw invalid; }
  // Do not allow a client to turn the daemon into an arbitrary URL fetcher.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !/^(?:(?:[a-z0-9-]+\.)*push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(url.hostname)) throw invalid;
  const { p256dh, auth } = sub.keys ?? {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string' ||
      !/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) throw invalid;
  try {
    crypto.ECDH.convertKey(Buffer.from(p256dh, 'base64url'), 'prime256v1');
  } catch { throw invalid; }
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export class CompletionPush {
  private keys: VapidKeys;
  private subject: string;
  private pending = new Set<Promise<void>>();

  constructor(private db: DaemonDatabase, private vault: RuntimeKeyVault, dataDir: string,
    subject?: string, private send = webpush.sendNotification) {
    if (!subject) {
      const cert = new crypto.X509Certificate(fs.readFileSync(path.join(dataDir, 'certs/server.crt')));
      const host = cert.subjectAltName?.match(/(?:IP Address|DNS):([\w.-]+)/)?.[1];
      if (!host) throw new Error('Set AGY_VAPID_SUBJECT to the public HTTPS origin.');
      subject = 'https://' + host + ':8443/';
    }
    this.subject = subject;
    const file = path.join(dataDir, 'push-vapid.json');
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600, flag: 'wx' });
    this.keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!this.keys.publicKey || !this.keys.privateKey) throw new Error('Invalid VAPID configuration.');
  }

  info(fingerprint: string) {
    const sub = this.db.pushSubscription(fingerprint);
    return { publicKey: this.keys.publicKey, subscribed: !!sub };
  }

  subscribe(fingerprint: string, input: unknown) {
    this.db.savePush(fingerprint, validate(input));
  }

  unsubscribe(fingerprint: string) {
    this.db.savePush(fingerprint, null);
  }

  notify(taskId: string, status: 'completed' | 'failed') {
    const delivery = this.deliver(taskId, status).catch(() => {
      // Never log endpoints, encryption keys or raw push-service errors.
      console.warn('Milo push delivery failed.');
    });
    this.pending.add(delivery);
    void delivery.finally(() => this.pending.delete(delivery));
  }

  async drain() { await Promise.all(this.pending); }

  private async deliver(taskId: string, status: 'completed' | 'failed') {
    const target = this.db.notificationTarget(taskId);
    if (!target || !this.vault.isAuthorizedClient(target.fingerprint)) return;
    const sub = this.db.pushSubscription(target.fingerprint);
    if (!sub) return;
    const payload = JSON.stringify({ status, sessionId: target.sessionId, taskId });
    try {
      await this.send(validate(sub), payload, {
        TTL: 3600, urgency: 'high', timeout: 8000,
        vapidDetails: { ...this.keys, subject: this.subject }
      });
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode;
      if (code !== 404 && code !== 410) throw error;
      if (this.db.pushSubscription(target.fingerprint)?.endpoint === sub.endpoint) this.unsubscribe(target.fingerprint);
    }
  }
}
