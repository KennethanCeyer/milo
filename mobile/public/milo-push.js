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
    await self.registration.showNotification('Milo', {
      body: failed ? '요청을 마치지 못했습니다. 대화에서 확인하세요.' : '응답이 완료되었습니다.',
      icon: '/icon-192.png',
      tag: 'milo-' + (payload.taskId || 'response'),
      data: { sessionId: payload.sessionId },
      ...(visible ? { silent: true } : { vibrate: [35] })
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const id = event.notification.data?.sessionId;
    const sessionId = typeof id === 'string' && /^ses_[a-z0-9_-]+$/i.test(id) ? id : null;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(c => new URL(c.url).pathname === '/');
    if (app) {
      await app.focus();
      app.postMessage({ type: 'milo-open', sessionId });
    } else {
      await self.clients.openWindow(sessionId ? '/#session=' + encodeURIComponent(sessionId) : '/');
    }
  })());
});
