import { expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';
import { DaemonDatabase } from '../src/db/database.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { CompletionPush } from '../src/push.js';
import { SecurityMonitor } from '../src/securityMonitor.js';
import { buildNotificationPreview, buildTaskNotificationPreview } from '../src/notificationSummary.js';
import { QueueManager } from '../src/queue/manager.js';

it('scopes encrypted notifications to the requesting certificate, includes rich summary and media, and drops expired endpoints', async () => {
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
      expect(encrypted.body?.toString()).not.toContain('Check server metrics');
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
    const input = { prompt: 'Check server metrics', model: 'codex', clientCn: 'phone', thinkingBudget: 4096 };
    const task = db.createTask({ ...input, notifyFingerprint: fingerprint });
    db.appendEvent(task.id, 'content_delta', { text: 'CPU is at 12% and memory is stable.\n![chart](workspace://media/chart.png)' });
    const unrelated = db.createTask({ ...input, notifyFingerprint: other });
    push.notify(unrelated.id, 'completed');
    push.notify(task.id, 'completed');
    await push.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(didEncrypt).toBe(true);
    expect(JSON.parse(send.mock.calls[0][1])).toEqual({
      status: 'completed',
      taskId: task.id,
      sessionId: null,
      title: 'Check server metrics',
      body: 'CPU is at 12% and memory is stable.',
      mediaPath: 'media/chart.png',
      mediaKind: 'image',
      image: '/api/files/content?path=media%2Fchart.png&raw=1'
    });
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

it('builds concise notification titles, bodies, and video/audio media attachments', () => {
  const videoPreview = buildNotificationPreview({
    prompt: 'Render demo clip',
    status: 'completed',
    sessionTitle: 'iOS Showcase',
    projectDirectory: 'uptrans',
    answerText: '## Done\nRendered the walkthrough clip at [demo.mp4](workspace://media/demo.mp4).'
  });
  expect(videoPreview.title).toBe('Render demo clip');
  expect(videoPreview.subtitle).toBe('iOS Showcase');
  expect(videoPreview.body).toContain('Rendered the walkthrough clip at demo.mp4.');
  expect(videoPreview.mediaPath).toBe('uptrans/media/demo.mp4');
  expect(videoPreview.mediaKind).toBe('video');

  const audioPreview = buildNotificationPreview({
    prompt: 'Synthesize voice memo',
    status: 'completed',
    answerText: 'Saved output to `audio/summary.m4a`.'
  });
  expect(audioPreview.mediaPath).toBe('audio/summary.m4a');
  expect(audioPreview.mediaKind).toBe('audio');

  const failPreview = buildNotificationPreview({
    prompt: 'Deploy release',
    status: 'failed',
    error: 'Connection refused on port 8443'
  });
  expect(failPreview.title).toBe('Deploy release');
  expect(failPreview.subtitle).toBe('Failed');
  expect(failPreview.body).toBe('Connection refused on port 8443');
});

it('summarizes only the final response after the last tool call in multi-turn tasks', () => {
  const db = new DaemonDatabase(':memory:');
  try {
    const task = db.createTask({ prompt: 'Audit server health', model: 'codex', clientCn: 'phone', thinkingBudget: 4096 });
    db.appendEvent(task.id, 'content_delta', { text: 'Let me inspect the server logs first...' });
    db.appendEvent(task.id, 'tool_call', { name: 'run_command', args: { cmd: 'uptime' } });
    db.appendEvent(task.id, 'tool_result', { name: 'run_command', result: 'up 12 days' });
    db.appendEvent(task.id, 'content_delta', { text: 'All services are healthy. Uptime is 12 days with 0 errors.' });
    db.updateTaskStatus(task.id, 'completed');

    const completed = db.getTask(task.id)!;
    const preview = buildTaskNotificationPreview(db, completed);
    expect(preview).not.toBeNull();
    expect(preview!.title).toBe('Audit server health');
    expect(preview!.body).toBe('All services are healthy. Uptime is 12 days with 0 errors.');
  } finally {
    db.close();
  }
});

it('pushes visual security alerts for federation attacks, sensitive file blocks, unauthorized access, and anomaly bursts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-secpush-'));
  const inboxFile = path.join(dir, 'inbox.jsonl');
  fs.writeFileSync(inboxFile, '');
  const fingerprint = 'c'.repeat(64);
  const { vault } = createEncryptedVault('gemini-key', [{ label: 'iphone', fingerprint }]);
  const runtime = new RuntimeKeyVault(vault);
  const db = new DaemonDatabase(':memory:');
  try {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const send = vi.fn(async (_sub, payload) => {
      sentPayloads.push(JSON.parse(String(payload)));
      return { statusCode: 201, body: '', headers: {} };
    });
    const push = new CompletionPush(db, runtime, dir, 'https://milo.example', send);
    const keys = { p256dh: webpush.generateVAPIDKeys().publicKey, auth: crypto.randomBytes(16).toString('base64url') };
    push.subscribe(fingerprint, { endpoint: 'https://web.push.apple.com/sec-test', keys });

    const monitor = new SecurityMonitor({ db, push, dataDir: dir, inboxPaths: [inboxFile], pollIntervalMs: 60_000 });
    monitor.start();

    // 1. Federation attack & sensitive file block via inbox.jsonl
    const evAttack = JSON.stringify({
      from: 'mac-runner',
      body: JSON.stringify({ type: 'security_rejected', id: 'atk1', from: 'rogue', peer: 'mac-runner', reason: 'secret_or_key_exfil', ok: false })
    });
    const evSensitive = JSON.stringify({
      from: 'win-runner',
      body: JSON.stringify({ type: 'security_rejected', id: 'pii1', from: 'wsl-coordinator', peer: 'win-runner', reason: 'sensitive_file_or_pii', ok: false })
    });
    fs.appendFileSync(inboxFile, evAttack + '\n' + evSensitive + '\n');
    monitor.pollInboxFiles();

    // 2. Unauthorized access + repeated failure anomaly burst
    for (let i = 0; i < 5; i += 1) {
      monitor.recordAuthFailure('GET', '/api/projects', 'mtls_or_proxy_rejected', '203.0.113.9');
    }
    await push.drain();
    monitor.stop();

    const byCategory = new Map(sentPayloads.map((p) => [p.category, p]));
    expect(byCategory.get('federation_attack')?.image).toBe('/alerts/federation-attack.png');
    expect(byCategory.get('sensitive_access')?.image).toBe('/alerts/sensitive-access.png');
    expect(byCategory.get('unauthorized_access')?.image).toBe('/alerts/unauthorized-access.png');
    expect(byCategory.get('anomaly_pattern')?.image).toBe('/alerts/anomaly-pattern.png');
    expect(String(byCategory.get('federation_attack')?.title)).toContain('페더레이션 공격');
    expect(String(byCategory.get('sensitive_access')?.body)).toContain('sensitive_file_or_pii');
    // Deduplication cooldown prevented 5 identical unauthorized_access pushes
    expect(sentPayloads.filter((p) => p.category === 'unauthorized_access').length).toBe(1);
    // Security host actions recorded for in-app triage
    expect(db.listHostActions({ category: 'security' }).length).toBeGreaterThanOrEqual(4);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('includes recent completed previews past queued backlog and attaches notificationPreview on terminal SSE status events', async () => {
  const fingerprint = 'c'.repeat(64);
  const { vault, clientUnlockKeys } = createEncryptedVault('test-key', [{ label: 'phone', fingerprint }]);
  const runtime = new RuntimeKeyVault(vault);
  runtime.unlock(fingerprint, clientUnlockKeys.phone);
  const db = new DaemonDatabase(':memory:');
  try {
    const fakeRunner = {
      runTask: vi.fn(async (opts: { callbacks: { onContentDelta: (text: string) => void } }) => {
        opts.callbacks.onContentDelta('Rendered release chart ![chart](charts/final.png) cleanly.');
      })
    };
    const queue = new QueueManager({
      db,
      vault: runtime,
      runner: fakeRunner as never,
      maxConcurrentSessions: 1
    });

    const terminalStatusEvents: Array<Record<string, unknown>> = [];
    queue.on('stream', (pkt: { event: string; data: Record<string, unknown> }) => {
      if (pkt.event === 'task_event') {
        const ev = pkt.data.event as { type?: string; payload?: Record<string, unknown> } | undefined;
        if (ev?.type === 'status' && ev.payload?.status === 'completed') {
          terminalStatusEvents.push(ev.payload);
        }
      }
    });

    const first = queue.enqueue({
      prompt: 'Generate release chart',
      model: 'gemini-2.5-flash',
      clientCn: 'phone'
    });
    await queue.waitForIdle();

    // Verify terminal SSE status event already includes notificationPreview (no race with queue_updated)
    expect(terminalStatusEvents.length).toBe(1);
    const ssePreview = terminalStatusEvents[0].notificationPreview as { title: string; body: string; mediaKind?: string; mediaPath?: string } | undefined;
    expect(ssePreview).toBeDefined();
    expect(ssePreview?.title).toBe('Generate release chart');
    expect(ssePreview?.body).toContain('Rendered release chart');
    expect(ssePreview?.mediaKind).toBe('image');
    expect(ssePreview?.mediaPath).toBe('charts/final.png');

    // Fill queue with 5 queued tasks so limit=3 alone would hide the completed task
    runtime.lock();
    for (let i = 0; i < 5; i += 1) {
      queue.enqueue({ prompt: `Queued job ${i}`, model: 'gemini-2.5-flash', clientCn: 'phone' });
    }
    const withoutExtra = queue.listTasks(3);
    expect(withoutExtra.some((t) => t.id === first.id)).toBe(false);

    const withExtra = queue.listTasks(3, undefined, 5);
    const found = withExtra.find((t) => t.id === first.id);
    expect(found).toBeDefined();
    expect(found?.notificationPreview?.title).toBe('Generate release chart');
    expect(found?.notificationPreview?.body).toContain('Rendered release chart');
    expect(found?.notificationPreview?.mediaKind).toBe('image');
  } finally {
    db.close();
  }
});

it('resolves only existing workspace media files and strips /goal prefix from titles', () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-media-ws-'));
  try {
    const realImg = path.join(wsDir, 'repos', 'demo', 'website', 'dist', 'og-image.png');
    fs.mkdirSync(path.dirname(realImg), { recursive: true });
    fs.writeFileSync(realImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const preview = buildNotificationPreview({
      prompt: '/goal Audit visual assets for demo repo',
      status: 'completed',
      answerText: 'Checked `missing.png` and verified `dist/og-image.png` rendered cleanly.',
      projectDirectory: 'repos/demo',
      workspaceDir: wsDir
    });
    expect(preview.title).toBe('Audit visual assets for demo repo');
    expect(preview.mediaPath).toBe('repos/demo/website/dist/og-image.png');
    expect(preview.mediaKind).toBe('image');
    expect(preview.imageUrl).toContain(encodeURIComponent('repos/demo/website/dist/og-image.png'));

    const missingOnly = buildNotificationPreview({
      prompt: '/goal Check missing image reference',
      status: 'completed',
      answerText: 'Mentioned `nonexistent.png` and `doc.tex` in prose.',
      projectDirectory: 'repos/demo',
      workspaceDir: wsDir
    });
    expect(missingOnly.mediaPath).toBeUndefined();
    expect(missingOnly.mediaKind).toBeUndefined();
    expect(missingOnly.imageUrl).toBeUndefined();
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
