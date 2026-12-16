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
    let body = failed ? '요청을 마치지 못했습니다. 대화에서 확인하세요.' : '응답이 완료되었습니다.';
    if (payload.kind === 'job_checkin') {
      const reason = payload.wakeReason;
      if (failed) {
        body = '장기 작업 점검 중 오류가 발생했습니다. 대화에서 확인하세요.';
      } else if (reason === 'error_pattern' || reason === 'process_failed' || reason === 'stalled') {
        body = '장기 작업에서 이상이 감지되어 조치했습니다. 대화에서 확인하세요.';
      } else if (reason === 'process_exited') {
        body = '장기 작업이 종료되어 결과를 보고했습니다.';
      } else {
        body = '장기 작업 정기 점검 보고가 도착했습니다.';
      }
    }
    await self.registration.showNotification('Milo', {
      body,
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
