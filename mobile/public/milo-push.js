// Notification-only worker. Never cache mTLS responses or pair URLs.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let payload = {};
    try { payload = event.data?.json() || {}; } catch {}
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const visible = windows.some(client => client.focused && client.visibilityState === 'visible');
    const failed = payload.status === 'failed';
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Milo';
    let body = typeof payload.body === 'string' && payload.body.trim()
      ? payload.body.trim()
      : (failed ? 'Request failed. Open the conversation for details.' : 'Response ready.');
    if (!payload.body && payload.kind === 'job_checkin') {
      const reason = payload.wakeReason;
      if (failed) {
        body = 'Background job check failed. Open the conversation for details.';
      } else if (reason === 'error_pattern' || reason === 'process_failed' || reason === 'stalled') {
        body = 'An issue was detected in a background job. Open the conversation for details.';
      } else if (reason === 'process_exited') {
        body = 'Background job finished and reported results.';
      } else {
        body = 'Scheduled background job check-in arrived.';
      }
    }
    if (payload.mediaKind === 'video' && !body.startsWith('[Video]')) {
      body = '[Video] ' + body;
    } else if (payload.mediaKind === 'audio' && !body.startsWith('[Audio]')) {
      body = '[Audio] ' + body;
    }
    const isSecurityAlert = payload.kind === 'security_alert';
    const notifOpts = {
      body,
      icon: '/icon-192.png',
      tag: isSecurityAlert
        ? 'milo-security-' + (typeof payload.category === 'string' ? payload.category : 'alert')
        : 'milo-' + (payload.taskId || 'response'),
      data: { sessionId: payload.sessionId, kind: payload.kind || 'task' },
      ...(isSecurityAlert
        ? { requireInteraction: true, vibrate: [90, 45, 90] }
        : (visible ? { silent: true } : { vibrate: [35] }))
    };
    if (
      typeof payload.image === 'string' &&
      (payload.image.startsWith('/api/files/content?') || /^\/alerts\/[a-z0-9-]+\.png$/i.test(payload.image))
    ) {
      notifOpts.image = payload.image;
    }
    await self.registration.showNotification(title, notifOpts);
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = event.notification.data?.sessionId;
    const sessionId = typeof id === 'string' && /^ses_[a-z0-9_-]+$/i.test(id) ? id : null;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(c => {
      try {
        const u = new URL(c.url);
        return u.origin === self.location.origin && !u.pathname.startsWith('/api/');
      } catch {
        return false;
      }
    });
    if (app) {
      await app.focus();
      app.postMessage({ type: 'milo-open', sessionId });
    } else {
      await self.clients.openWindow(sessionId ? '/sessions/' + encodeURIComponent(sessionId) : '/');
    }
  })());
});
