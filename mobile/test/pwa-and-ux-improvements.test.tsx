import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { SessionsHomeView, formatRelativeTime } from '../src/components/SessionsHomeView';
import { DaemonApiClient, type ProjectRecord, type SessionRecord, type TaskRecord } from '../src/api/client';
import { _resetPwaStateForTests } from '../src/utils/pwa';
import { clearHomeSnapshot, loadHomeSnapshot, saveHomeSnapshot } from '../src/utils/uiCache';

function makeProject(i: number): ProjectRecord {
  return {
    id: `prj_${i}`,
    name: `Project ${i}`,
    directory: `repos/project-${i}`,
    createdAt: `2026-12-01T00:00:00.000Z`
  };
}

function makeSession(overrides: Partial<SessionRecord> & { id: string }): SessionRecord {
  return {
    projectId: 'prj_1',
    projectName: 'Project 1',
    projectDirectory: 'repos/project-1',
    title: `Session ${overrides.id}`,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    taskCount: 2,
    runningCount: 0,
    queuedCount: 0,
    ...overrides
  };
}

function createMemoryCacheStorage() {
  const stores = new Map<string, Map<string, Response>>();
  const storage = {
    open: vi.fn(async (name: string) => {
      let bucket = stores.get(name);
      if (!bucket) {
        bucket = new Map();
        stores.set(name, bucket);
      }
      return {
        match: vi.fn(async (key: string | Request) => {
          const k = typeof key === 'string' ? key : new URL(key.url).pathname;
          const hit = bucket!.get(k);
          return hit ? hit.clone() : undefined;
        }),
        put: vi.fn(async (key: string | Request, resp: Response) => {
          const k = typeof key === 'string' ? key : new URL(key.url).pathname;
          bucket!.set(k, resp.clone());
        }),
        delete: vi.fn(async (key: string | Request) => {
          const k = typeof key === 'string' ? key : new URL(key.url).pathname;
          return bucket!.delete(k);
        })
      };
    }),
    keys: vi.fn(async () => Array.from(stores.keys())),
    delete: vi.fn(async (name: string) => stores.delete(name))
  };
  return { storage, stores };
}

afterEach(() => {
  _resetPwaStateForTests();
  clearHomeSnapshot();
  try {
    delete (window as unknown as Record<string, unknown>).__miloPendingOpenSessionId;
  } catch {}
  vi.restoreAllMocks();
});

describe('SessionsHomeView scroll compaction, filtering, search, and relative time', () => {
  it('formats relative timestamps accurately', () => {
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    expect(formatRelativeTime('2026-12-18T11:59:30.000Z', now)).toBe('now');
    expect(formatRelativeTime('2026-12-18T11:55:00.000Z', now)).toBe('5m');
    expect(formatRelativeTime('2026-12-18T09:00:00.000Z', now)).toBe('3h');
    expect(formatRelativeTime('2026-12-14T12:00:00.000Z', now)).toBe('4d');
    expect(formatRelativeTime('2026-10-05T12:00:00.000Z', now)).toBe('Oct 5');
    expect(formatRelativeTime(null, now)).toBe('');
  });

  it('caps older sessions per group and collapses older projects in Recent mode while keeping active sessions visible', async () => {
    const user = userEvent.setup();
    const projects = Array.from({ length: 9 }, (_, idx) => makeProject(idx + 1));
    const sessions: SessionRecord[] = [];

    // 5 general sessions (1 running, 4 idle)
    for (let i = 1; i <= 5; i += 1) {
      sessions.push(
        makeSession({
          id: `ses_gen_${i}`,
          projectId: null,
          projectName: 'General',
          projectDirectory: '',
          title: `General Chat ${i}`,
          updatedAt: `2026-12-1${i}T10:00:00.000Z`,
          runningCount: i === 1 ? 1 : 0
        })
      );
    }

    // 4 sessions in project 1, 1 session in projects 2..9
    for (let p = 1; p <= 9; p += 1) {
      const count = p === 1 ? 4 : 1;
      for (let s = 1; s <= count; s += 1) {
        sessions.push(
          makeSession({
            id: `ses_p${p}_${s}`,
            projectId: `prj_${p}`,
            projectName: `Project ${p}`,
            projectDirectory: `repos/project-${p}`,
            title: `P${p} Session ${s}`,
            updatedAt: `2026-12-${String(10 + p).padStart(2, '0')}T0${s}:00:00.000Z`
          })
        );
      }
    }

    render(
      <SessionsHomeView
        projects={projects}
        sessions={sessions}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onDeleteSession={vi.fn().mockResolvedValue(undefined)}
        onDeleteProject={vi.fn().mockResolvedValue(undefined)}
      />
    );

    // General caps at 3 sessions in Recent mode (active ses_gen_1 bubbles to top + 2 newest)
    expect(screen.getByTestId('session-row-ses_gen_1')).toBeInTheDocument();
    expect(screen.getByTestId('expand-group-sessions-general')).toHaveTextContent('Show 2 older sessions');

    // Expand General older sessions inline -> all 5 shown -> collapse back
    await user.click(screen.getByTestId('expand-group-sessions-general'));
    expect(screen.getByTestId('session-row-ses_gen_2')).toBeInTheDocument();
    await user.click(screen.getByTestId('collapse-group-sessions-general'));
    expect(screen.getByTestId('expand-group-sessions-general')).toBeInTheDocument();

    // Only top 6 recent projects are shown directly; projects #7..#9 (oldest: prj_1, prj_2, prj_3) collapse into Older projects
    expect(screen.getByTestId('older-projects-group')).toBeInTheDocument();
    expect(screen.getByTestId('toggle-older-projects-btn')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('older-projects-list')).not.toBeInTheDocument();

    // Expand Older projects -> Project 1 appears with its per-group cap (2 of 4 shown)
    await user.click(screen.getByTestId('toggle-older-projects-btn'));
    expect(screen.getByTestId('older-projects-list')).toBeInTheDocument();
    expect(screen.getByTestId('expand-group-sessions-prj_1')).toHaveTextContent('Show 2 older sessions');

    // Active filter shows only running/queued sessions
    await user.click(screen.getByTestId('filter-sessions-active'));
    expect(screen.getByTestId('session-row-ses_gen_1')).toBeInTheDocument();
    expect(screen.queryByTestId('project-group-prj_9')).not.toBeInTheDocument();

    // All filter shows all projects & sessions without capping
    await user.click(screen.getByTestId('filter-sessions-all'));
    expect(screen.getByTestId('session-row-ses_p1_1')).toBeInTheDocument();
    expect(screen.queryByTestId('older-projects-group')).not.toBeInTheDocument();

    // Search filters across project name & session title
    await user.type(screen.getByTestId('sessions-search-input'), 'P1 Session 1');
    expect(screen.getByTestId('session-row-ses_p1_1')).toBeInTheDocument();
    expect(screen.queryByTestId('session-row-ses_p9_1')).not.toBeInTheDocument();

    // Unmatched search displays compact filter-empty state with reset button
    await user.clear(screen.getByTestId('sessions-search-input'));
    await user.type(screen.getByTestId('sessions-search-input'), 'definitely-not-found-xyz');
    expect(screen.getByTestId('sessions-filter-empty')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show recent' }));
    expect(screen.getByTestId('sessions-search-input')).toHaveValue('');
  });
});

describe('Zero false empty-state flash (skeleton loaders & SWR snapshot cache)', () => {
  it('shows skeleton loader instead of empty state while initial sessions and session turns are loading', async () => {
    let resolveSessions!: (v: { projects: ProjectRecord[]; sessions: SessionRecord[] }) => void;
    let resolveQueue!: (v: { tasks: TaskRecord[]; activeTaskId: string | null; vault: { unlocked: boolean; unlockedBy: string | null; unlockedAt: string | null; authorizedClients: number } }) => void;

    const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'k' });
    vi.spyOn(api, 'getModels').mockResolvedValue({ stale: [], models: [] });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'fp' },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'listSessions').mockImplementation(
      () => new Promise((res) => { resolveSessions = res; })
    );
    vi.spyOn(api, 'listQueue').mockImplementation(
      () => new Promise((res) => { resolveQueue = res; })
    );
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    render(<App apiClient={api} />);

    // While listSessions is pending -> skeleton is shown, NEVER sessions-empty!
    expect(screen.getByTestId('sessions-loading-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('sessions-empty')).not.toBeInTheDocument();

    // Resolve sessions with 1 session, while listQueue is STILL pending
    await act(async () => {
      resolveSessions({
        projects: [makeProject(1)],
        sessions: [makeSession({ id: 'ses_1', projectId: 'prj_1', title: 'Alpha Chat', taskCount: 1 })]
      });
    });

    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());

    // Enter session while listQueue is still pending -> shows session-turns-loading skeleton, NOT empty starters!
    fireEvent.click(screen.getByText('Alpha Chat'));
    await waitFor(() => expect(screen.getByTestId('session-turns-loading')).toBeInTheDocument());
    expect(screen.queryByText('Explain this project')).not.toBeInTheDocument();

    // Resolve queue -> renders actual turn
    await act(async () => {
      resolveQueue({
        tasks: [
          {
            id: 'tsk_1',
            sessionId: 'ses_1',
            prompt: 'Hello Milo',
            status: 'completed',
            position: 0,
            model: 'gemini-4-neon',
            thinkingBudget: 2048,
            clientCn: 'dev',
            createdAt: '2026-12-18T00:01:00Z',
            startedAt: '2026-12-18T00:01:01Z',
            completedAt: '2026-12-18T00:01:05Z',
            error: null
          }
        ],
        activeTaskId: null,
        vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1 }
      });
    });

    await waitFor(() => expect(screen.getByTestId('task-turn-tsk_1')).toBeInTheDocument());
  });

  it('persists, hydrates, expires, and clears lightweight home snapshots safely', () => {
    const projects = [makeProject(1)];
    const sessions = [makeSession({ id: 'ses_cached' })];
    saveHomeSnapshot(projects, sessions);
    const loaded = loadHomeSnapshot();
    expect(loaded?.projects).toHaveLength(1);
    expect(loaded?.sessions[0].id).toBe('ses_cached');

    // Expired snapshot (>24h) is ignored and evicted
    localStorage.setItem(
      'milo_home_snapshot_v1',
      JSON.stringify({ projects, sessions, savedAt: Date.now() - 90_000_000 })
    );
    expect(loadHomeSnapshot()).toBeNull();

    saveHomeSnapshot(projects, sessions);
    clearHomeSnapshot();
    expect(loadHomeSnapshot()).toBeNull();
  });
});

describe('PWA manifest, Service Worker app-shell security, and bulletproof push notification deep-linking', () => {
  it('provides a complete PWA manifest and links it with credentials in index.html', () => {
    const manifestPath = path.resolve(__dirname, '../public/manifest.webmanifest');
    const htmlPath = path.resolve(__dirname, '../index.html');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const html = fs.readFileSync(htmlPath, 'utf8');

    expect(manifest.id).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons.some((i: { purpose: string }) => i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some((i: { purpose: string }) => i.purpose === 'maskable')).toBe(true);
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"');
  });

  it('registers /milo-push.js on startup and handles beforeinstallprompt in SettingsSheet', async () => {
    const user = userEvent.setup();
    const registerMock = vi.fn().mockResolvedValue({ update: vi.fn().mockResolvedValue(undefined) });
    const swMock = {
      register: registerMock,
      getRegistration: vi.fn().mockResolvedValue(null),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      ready: Promise.resolve({ pushManager: { getSubscription: vi.fn().mockResolvedValue(null) } })
    };
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: swMock });

    const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'k' });
    vi.spyOn(api, 'getModels').mockResolvedValue({ stale: [], models: [] });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'fp' },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({ projects: [], sessions: [] });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'pushInfo').mockResolvedValue({ publicKey: '', subscribed: false });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    render(<App apiClient={api} />);

    await waitFor(() =>
      expect(registerMock).toHaveBeenCalledWith('/milo-push.js', { scope: '/', updateViaCache: 'none' })
    );

    // Fire beforeinstallprompt and verify SettingsSheet exposes Install button
    const promptSpy = vi.fn().mockResolvedValue(undefined);
    const installEvent = new Event('beforeinstallprompt') as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: 'accepted'; platform: string }>;
    };
    installEvent.prompt = promptSpy;
    installEvent.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
    act(() => {
      window.dispatchEvent(installEvent);
    });

    await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
    await waitFor(() => expect(screen.getByTestId('pwa-install-btn')).toBeInTheDocument());
    await user.click(screen.getByTestId('pwa-install-btn'));
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });

  it('claims pending deep-link intent from Cache API on cold PWA launch even when OS opens start_url "/"', async () => {
    const { storage } = createMemoryCacheStorage();
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: storage });

    // Simulate Service Worker storing a fresh notificationclick intent before iOS opened '/'
    const cache = await storage.open('milo-nav-intent-v1');
    await cache.put(
      '/__milo_pending_open__',
      new Response(JSON.stringify({ sessionId: 'ses_push_target', ts: Date.now(), nonce: 'n1' }), {
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'k' });
    vi.spyOn(api, 'getModels').mockResolvedValue({ stale: [], models: [] });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'fp' },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({
      projects: [makeProject(1)],
      sessions: [makeSession({ id: 'ses_push_target', title: 'Push Target Session' })]
    });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    window.history.replaceState(null, '', '/');
    render(<App apiClient={api} />);

    // App automatically navigates from '/' straight into /sessions/ses_push_target!
    await waitFor(() => expect(window.location.pathname).toBe('/sessions/ses_push_target'));
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(screen.getByText('Push Target Session')).toBeInTheDocument();

    // Pending intent was deleted (single-consumption)
    expect(await cache.match('/__milo_pending_open__')).toBeUndefined();
  });

  it('acks SW milo-open message and shows loading (not Session not found) while fetching a newly created session', async () => {
    const swListeners: Array<(ev: MessageEvent) => void> = [];
    const swMock = {
      register: vi.fn().mockResolvedValue({}),
      getRegistration: vi.fn().mockResolvedValue(null),
      addEventListener: vi.fn((type: string, fn: (ev: MessageEvent) => void) => {
        if (type === 'message') swListeners.push(fn);
      }),
      removeEventListener: vi.fn(),
      controller: { postMessage: vi.fn() }
    };
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: swMock });

    let callCount = 0;
    let resolveSecondSessions!: (v: { projects: ProjectRecord[]; sessions: SessionRecord[] }) => void;

    const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'k' });
    vi.spyOn(api, 'getModels').mockResolvedValue({ stale: [], models: [] });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'fp' },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'listSessions').mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          projects: [makeProject(1)],
          sessions: [makeSession({ id: 'ses_existing', title: 'Old Session' })]
        });
      }
      return new Promise((res) => {
        resolveSecondSessions = res;
      });
    });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-12-18T00:00:00Z', authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    render(<App apiClient={api} />);
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());

    // Simulate SW posting milo-open for a brand-new session not yet in state
    const sourceMock = { postMessage: vi.fn() };
    act(() => {
      for (const fn of swListeners) {
        fn({
          data: { type: 'milo-open', sessionId: 'ses_brand_new', nonce: 'nonce-42' },
          source: sourceMock
        } as unknown as MessageEvent);
      }
    });

    // Immediately ACKs back to SW and shows loading skeleton (NOT session-not-found!)
    expect(sourceMock.postMessage).toHaveBeenCalledWith({ type: 'milo-open-ack', nonce: 'nonce-42' });
    expect(window.location.pathname).toBe('/sessions/ses_brand_new');
    expect(screen.getByTestId('session-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('session-not-found')).not.toBeInTheDocument();

    // Once refreshed sessions arrive, lands directly in the session view
    await act(async () => {
      resolveSecondSessions({
        projects: [makeProject(1)],
        sessions: [
          makeSession({ id: 'ses_existing', title: 'Old Session' }),
          makeSession({ id: 'ses_brand_new', title: 'Brand New Notified Session' })
        ]
      });
    });

    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(screen.getByText('Brand New Notified Session')).toBeInTheDocument();
  });

  it('executes milo-push.js notificationclick fallback navigate when client does not ACK and never intercepts /api/*', async () => {
    const swPath = path.resolve(__dirname, '../public/milo-push.js');
    const code = fs.readFileSync(swPath, 'utf8');
    const listeners = new Map<string, (ev: unknown) => void>();
    const { storage } = createMemoryCacheStorage();

    const navigateMock = vi.fn().mockResolvedValue(undefined);
    const focusMock = vi.fn().mockResolvedValue(undefined);
    const postMessageMock = vi.fn();
    const fakeClient = {
      url: 'https://milo.example.com/',
      visibilityState: 'hidden',
      focused: false,
      focus: focusMock,
      postMessage: postMessageMock,
      navigate: navigateMock
    };

    const sandbox: Record<string, unknown> = {
      URL,
      Response,
      Map,
      Promise,
      Date,
      Math,
      JSON,
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      caches: storage,
      fetch: vi.fn(),
      self: {
        location: new URL('https://milo.example.com/milo-push.js'),
        addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(type, fn),
        skipWaiting: vi.fn().mockResolvedValue(undefined),
        clients: {
          claim: vi.fn().mockResolvedValue(undefined),
          matchAll: vi.fn().mockResolvedValue([fakeClient]),
          openWindow: vi.fn().mockResolvedValue(null)
        },
        registration: {
          showNotification: vi.fn().mockResolvedValue(undefined)
        }
      }
    };
    vm.runInNewContext(code, sandbox);

    // 1. Sensitive /api/* fetch is NEVER intercepted (respondWith not called)
    const apiRespondWith = vi.fn();
    listeners.get('fetch')!({
      request: { method: 'GET', url: 'https://milo.example.com/api/sessions', mode: 'cors' },
      respondWith: apiRespondWith
    });
    expect(apiRespondWith).not.toHaveBeenCalled();

    // 2. notificationclick with unacknowledged client falls back to client.navigate('/sessions/ses_fallback')
    let waitPromise: Promise<void> = Promise.resolve();
    listeners.get('notificationclick')!({
      notification: { close: vi.fn(), data: { sessionId: 'ses_fallback' } },
      waitUntil: (p: Promise<void>) => {
        waitPromise = p;
      }
    });
    await waitPromise;

    expect(focusMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'milo-open', sessionId: 'ses_fallback' })
    );
    expect(navigateMock).toHaveBeenCalledWith('https://milo.example.com/sessions/ses_fallback');
  });
});
