import { useEffect, useState } from 'react';
import type { DaemonApiClient } from '../api/client';
import { getMiloNative } from '../utils/nativeBridge';

function decodeKey(key: string) {
  const bytes = atob(key.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(key.length / 4) * 4, '='));
  return Uint8Array.from(bytes, code => code.charCodeAt(0));
}

export function PushSettings({ api }: { api: DaemonApiClient }) {
  const nativeBridge = getMiloNative();
  const webSupported = !nativeBridge && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const supported = !!nativeBridge || webSupported;

  const [config, setConfig] = useState<{ manager: PushManager; key: string }>();
  const [nativeReady, setNativeReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let closed = false;
    if (nativeBridge) {
      void nativeBridge.notifications.getStatus().then((st) => {
        if (closed) return;
        setEnabled(st.enabled);
        setNativeReady(true);
        if (st.permission === 'denied') {
          setError('Notifications are blocked. Allow them in iPhone Settings → Milo → Notifications.');
        }
      }).catch(() => {
        if (!closed) setError('Could not check native notification status.');
      });
      return () => { closed = true; };
    }

    if (!webSupported) return;
    async function prepare() {
      const info = await api.pushInfo();
      await navigator.serviceWorker.register('/milo-push.js', { scope: '/', updateViaCache: 'none' });
      const { pushManager } = await navigator.serviceWorker.ready;
      const sub = await pushManager.getSubscription();
      if (closed) return;
      setEnabled(!!sub && info.subscribed && Notification.permission === 'granted');
      setConfig({ manager: pushManager, key: info.publicKey });
    }
    void prepare().catch(() => { if (!closed) setError('Push setup failed. Reopen Settings to retry.'); });
    return () => { closed = true; };
  }, [api, nativeBridge, webSupported]);

  async function toggle() {
    if (busy) return;
    if (nativeBridge) {
      setBusy(true);
      setError('');
      try {
        const next = enabled
          ? await nativeBridge.notifications.disable()
          : await nativeBridge.notifications.enable();
        setEnabled(next.enabled);
        if (next.permission === 'denied') {
          setError('Notifications are blocked. Allow them in iPhone Settings → Milo → Notifications.');
        }
      } catch {
        setError('Could not update native notifications.');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!config) return;
    setBusy(true);
    setError('');
    try {
      if (enabled) {
        await api.setPush(null);
        setEnabled(false);
        const sub = await config.manager.getSubscription();
        if (sub) await sub.unsubscribe();
      } else {
        // Start the permission request within the user's tap, before any network await.
        const sub = await config.manager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(config.key) });
        await api.setPush(sub.toJSON());
        setEnabled(true);
      }
    } catch {
      setError(Notification.permission === 'denied'
        ? 'Notifications are blocked. Allow them in device settings.'
        : 'Could not update notifications. Open Milo from the Home Screen and retry.');
    } finally { setBusy(false); }
  }

  const ready = nativeBridge ? nativeReady : !!config;

  return <div className="field-group">
    <div className="model-settings-head">
      <span className="field-label">Response notifications</span>
      {supported && <button type="button" className="push-toggle" onClick={() => void toggle()}
        disabled={!ready || busy} aria-pressed={enabled}>
        <i className={enabled ? 'ri-notification-3-fill' : 'ri-notification-3-line'} />
        {busy ? 'Updating…' : enabled ? 'Turn off' : 'Enable'}
      </button>}
    </div>
    <span className="agent-note" role="status">{!supported
      ? 'Web Push unavailable here. On iPhone, open Milo from the Home Screen on iOS 16.4 or later.'
      : error || (nativeBridge
        ? (enabled
          ? 'Native iOS alerts on. Notifies with sound and haptics when a request finishes or fails.'
          : 'Get native iOS completion alerts with sound and haptics when a request finishes or fails.')
        : (enabled
          ? 'On for this device. Message content stays private.'
          : 'Get a notification when a request finishes or fails, even with Milo closed.'))}</span>
  </div>;
}
