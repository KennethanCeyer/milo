// Milo PWA & Push Notification Service Worker.
// Security rule: NEVER cache /api/*, /mcp, /internal/*, /enroll, or any pair/token/code URLs.
const APP_SHELL_CACHE = 'milo-shell-v2';
const NAV_INTENT_CACHE = 'milo-nav-intent-v1';
const APP_SHELL_KEY = '/__milo_app_shell__';
const NAV_INTENT_KEY = '/__milo_pending_open__';
const NAV_INTENT_TTL_MS = 20_000;
const SESSION_ID_RE = /^ses_[a-z0-9_-]+$/i;

const PRECACHE_URLS = [
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/favicon.png?v=2',
  '/apple-touch-icon.png?v=2'
];

let pendingOpenMemory = null;
const ackWaiters = new Map();

function sanitizeSessionId(candidate) {
  return typeof candidate === 'string' && SESSION_ID_RE.test(candidate) ? candidate : null;
}

function makeNonce() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

async function storePendingOpen(intent) {
  pendingOpenMemory = intent;
  try {
    const cache = await caches.open(NAV_INTENT_CACHE);
    await cache.put(
      NAV_INTENT_KEY,
      new Response(JSON.stringify(intent), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      })
    );
  } catch {
    // Ignore storage quota / private mode failures
  }
}

async function clearPendingOpen(expectedNonce) {
  if (!expectedNonce || pendingOpenMemory?.nonce === expectedNonce) {
    pendingOpenMemory = null;
  }
  try {
    const cache = await caches.open(NAV_INTENT_CACHE);
    if (expectedNonce) {
      const existing = await cache.match(NAV_INTENT_KEY);
      if (existing) {
        const data = await existing.json().catch(() => null);
        if (data && data.nonce && data.nonce !== expectedNonce) return;
      }
    }
    await cache.delete(NAV_INTENT_KEY);
  } catch {
    // Ignore
  }
}

async function readPendingOpen() {
  const now = Date.now();
  if (pendingOpenMemory && now - pendingOpenMemory.ts <= NAV_INTENT_TTL_MS) {
    return pendingOpenMemory;
  }
  pendingOpenMemory = null;
  try {
    const cache = await caches.open(NAV_INTENT_CACHE);
    const resp = await cache.match(NAV_INTENT_KEY);
    if (!resp) return null;
    const data = await resp.json().catch(() => null);
    if (!data || !sanitizeSessionId(data.sessionId) || typeof data.ts !== 'number') {
      await cache.delete(NAV_INTENT_KEY);
      return null;
    }
    if (now - data.ts > NAV_INTENT_TTL_MS) {
      await cache.delete(NAV_INTENT_KEY);
      return null;
    }
    pendingOpenMemory = data;
    return data;
  } catch {
    return null;
  }
}

function isSensitiveUrl(url) {
  if (url.origin !== self.location.origin) return true;
  const p = url.pathname;
  if (
    p.startsWith('/api/') ||
    p === '/mcp' ||
    p.startsWith('/mcp/') ||
    p.startsWith('/internal/') ||
    p === '/enroll' ||
    p.startsWith('/enroll/')
  ) {
    return true;
  }
  const search = url.search.toLowerCase();
  if (search.includes('pair=') || search.includes('token=') || search.includes('code=')) {
    return true;
  }
  return false;
}

function isCacheableStaticAsset(url) {
  const p = url.pathname;
  if (p.startsWith('/assets/') || p.startsWith('/fonts/') || p.startsWith('/alerts/')) {
    return true;
  }
  return (
    p === '/icon-192.png' ||
    p === '/icon-512.png' ||
    p === '/favicon.ico' ||
    p === '/favicon.png' ||
    p === '/favicon-32x32.png' ||
    p === '/apple-touch-icon.png'
  );
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_SHELL_CACHE);
      await Promise.allSettled(
        PRECACHE_URLS.map(async url => {
          const resp = await fetch(url, { cache: 'no-cache' });
          if (resp && resp.ok) await cache.put(url, resp);
        })
      );
    } catch {
      // Never block SW install on precache issues
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(k => k !== APP_SHELL_CACHE && k !== NAV_INTENT_CACHE)
          .map(k => caches.delete(k))
      );
    } catch {
      // Ignore
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (isSensitiveUrl(url)) return;

  // 1. Navigation requests: Network-First with cached app-shell offline fallback
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const resp = await fetch(req);
        if (resp && resp.ok && resp.type === 'basic') {
          const ct = resp.headers.get('content-type') || '';
          if (ct.includes('text/html')) {
            const clone = resp.clone();
            const cache = await caches.open(APP_SHELL_CACHE);
            void cache.put(APP_SHELL_KEY, clone).catch(() => {});
          }
        }
        return resp;
      } catch {
        const cache = await caches.open(APP_SHELL_CACHE);
        const fallback = await cache.match(APP_SHELL_KEY);
        if (fallback) return fallback;
        return new Response(
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Milo — Offline</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0B0B0C;color:#F4F4F5;font-family:system-ui,-apple-system,sans-serif;text-align:center;padding:24px}h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#9CA3AF;margin:0 0 16px}button{background:#2563EB;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer}</style></head><body><div><h1>Milo is offline</h1><p>Check your connection and try again.</p><button onclick="location.reload()">Retry</button></div></body></html>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  // 2. Web App Manifest: Network-First with cache fallback
  if (url.pathname === '/manifest.webmanifest') {
    event.respondWith((async () => {
      try {
        const resp = await fetch(req);
        if (resp && resp.ok) {
          const cache = await caches.open(APP_SHELL_CACHE);
          void cache.put(req, resp.clone()).catch(() => {});
        }
        return resp;
      } catch {
        const cache = await caches.open(APP_SHELL_CACHE);
        const cached = await cache.match(req) || await cache.match('/manifest.webmanifest');
        if (cached) return cached;
        throw new Error('Offline');
      }
    })());
    return;
  }

  // 3. Immutable hashed static assets, fonts, and app icons: Cache-First
  if (isCacheableStaticAsset(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(APP_SHELL_CACHE);
      const cached = await cache.match(req);
      if (cached) return cached;
      const resp = await fetch(req);
      if (resp && resp.ok && resp.type === 'basic') {
        void cache.put(req, resp.clone()).catch(() => {});
      }
      return resp;
    })());
  }
});

self.addEventListener('message', event => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'milo-open-ack' && typeof data.nonce === 'string') {
    const resolve = ackWaiters.get(data.nonce);
    if (resolve) {
      ackWaiters.delete(data.nonce);
      resolve(true);
    }
    event.waitUntil(clearPendingOpen(data.nonce));
    return;
  }

  if (data.type === 'milo-claim-pending-open') {
    event.waitUntil((async () => {
      const intent = await readPendingOpen();
      if (!intent) return;
      await clearPendingOpen(intent.nonce);
      const payload = {
        type: 'milo-open',
        sessionId: intent.sessionId,
        nonce: intent.nonce,
        ts: intent.ts
      };
      if (event.ports && event.ports[0]) {
        event.ports[0].postMessage(payload);
      } else if (event.source && typeof event.source.postMessage === 'function') {
        event.source.postMessage(payload);
      }
    })());
  }
});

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
      badge: '/icon-192.png',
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

function waitForAck(nonce, timeoutMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      ackWaiters.delete(nonce);
      resolve(false);
    }, timeoutMs);
    ackWaiters.set(nonce, () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const sessionId = sanitizeSessionId(event.notification.data?.sessionId);
    const targetPath = sessionId ? '/sessions/' + encodeURIComponent(sessionId) : '/';
    const targetUrl = new URL(targetPath, self.location.origin).href;
    const nonce = makeNonce();

    if (sessionId) {
      await storePendingOpen({ sessionId, ts: Date.now(), nonce });
    }

    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const sameOriginWindows = windows.filter(c => {
      try {
        const u = new URL(c.url);
        return u.origin === self.location.origin && !u.pathname.startsWith('/api/');
      } catch {
        return false;
      }
    });
    // Prefer an already-visible or already-open session window
    const app =
      sameOriginWindows.find(c => c.visibilityState === 'visible') ||
      sameOriginWindows[0] ||
      null;

    if (app) {
      try {
        await app.focus();
      } catch {
        // Focus may reject on some mobile browsers when waking from background
      }
      if (sessionId) {
        const ackPromise = waitForAck(nonce, 350);
        try {
          app.postMessage({ type: 'milo-open', sessionId, nonce, ts: Date.now() });
        } catch {
          // Will fall through to navigate below
        }
        const acked = await ackPromise;
        if (!acked) {
          // Client was frozen, reloading, or not yet hydrated — navigate directly
          let alreadyThere = false;
          try {
            alreadyThere = new URL(app.url).pathname.replace(/\/+$/, '') === targetPath;
          } catch {}
          if (!alreadyThere && typeof app.navigate === 'function') {
            try {
              await app.navigate(targetUrl);
            } catch {
              // Pending intent in Cache API remains claimable on client mount
            }
          }
        }
      }
      return;
    }

    if (typeof self.clients.openWindow === 'function') {
      try {
        const opened = await self.clients.openWindow(targetUrl);
        if (opened && sessionId) {
          // Also nudge once opened in case the OS restored start_url ('/') instead of targetUrl
          try {
            opened.postMessage({ type: 'milo-open', sessionId, nonce, ts: Date.now() });
          } catch {}
        }
      } catch {
        // Pending intent remains in Cache API for when the app opens
      }
    }
  })());
});
