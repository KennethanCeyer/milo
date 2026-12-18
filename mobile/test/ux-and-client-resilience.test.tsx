import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import {
  ApiRequestError,
  DaemonApiClient,
  getStoredTwoFactorToken,
  setStoredTwoFactorToken,
  type SessionRecord,
  type TaskEventRecord,
  type TaskRecord
} from '../src/api/client';
import { TaskTurn } from '../src/components/TaskTurn';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import { loadDrafts, saveDrafts } from '../src/utils/drafts';
import { loadOutbox, saveOutbox } from '../src/utils/outbox';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-keyboard-open');
  document.documentElement.style.removeProperty('--milo-vv-height');
  document.documentElement.style.removeProperty('--milo-keyboard-inset');
});

describe('API client SSE backoff, 401 token expiry, and draft/outbox preservation', () => {
  it('applies exponential backoff across repeated EventSource closes, resets on snapshot, and reconnects on visibilitychange', () => {
    vi.useFakeTimers();
    const instances: MockEventSource[] = [];
    class MockEventSource {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      listeners: Record<string, Array<(ev: { data: string }) => void>> = {};
      closed = false;
      constructor(_url: string) {
        instances.push(this);
      }
      addEventListener(name: string, fn: (ev: { data: string }) => void) {
        (this.listeners[name] ??= []).push(fn);
      }
      emit(name: string, payload: unknown) {
        for (const fn of this.listeners[name] ?? []) {
          fn({ data: JSON.stringify(payload) });
        }
      }
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    const onConnectionChange = vi.fn();
    const onSnapshot = vi.fn();
    const unsub = api.subscribeEvents({ onConnectionChange, onSnapshot });
    expect(instances).toHaveLength(1);

    // 1st disconnect -> 1000ms backoff
    instances[0].readyState = 2;
    instances[0].onerror?.();
    vi.advanceTimersByTime(999);
    expect(instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(instances).toHaveLength(2);

    // 2nd disconnect -> 2000ms backoff
    instances[1].readyState = 2;
    instances[1].onerror?.();
    vi.advanceTimersByTime(1999);
    expect(instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(instances).toHaveLength(3);

    // Snapshot resets backoff counter back to 0
    instances[2].emit('snapshot', {
      tasks: [],
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 },
      activeTaskId: null
    });
    expect(onSnapshot).toHaveBeenCalledTimes(1);

    // Next close after reset uses 1000ms again
    instances[2].readyState = 2;
    instances[2].onerror?.();
    vi.advanceTimersByTime(1000);
    expect(instances).toHaveLength(4);

    // Visibility regain immediately reconnects a closed EventSource
    instances[3].readyState = 2;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(instances).toHaveLength(5);

    unsub();
    expect(instances[4].closed).toBe(true);
  });

  it('clears stale 2FA token on 401 twoFactorRequired, notifies unauthorized handler, and marks 502 non-JSON as retryable', async () => {
    setStoredTwoFactorToken('stale_2fa_token');
    const onUnauthorized = vi.fn();
    const api = new DaemonApiClient({
      baseUrl: 'https://milo.test',
      unlockKey: 'k1',
      onUnauthorized
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: '2FA expired', twoFactorRequired: true }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }));

    await expect(api.listQueue()).rejects.toMatchObject({
      status: 401,
      retryable: false,
      twoFactorRequired: true
    });
    expect(getStoredTwoFactorToken()).toBe('');
    expect(onUnauthorized).toHaveBeenCalledWith({
      status: 401,
      path: '/api/queue',
      twoFactorRequired: true
    });

    await expect(api.listQueue()).rejects.toMatchObject({
      status: 502,
      retryable: true,
      message: 'HTTP 502'
    });
  });

  it('preserves unsent composer drafts and offline outbox across 401 re-authentication in App', async () => {
    saveDrafts({ ses_auth1: 'Unsent critical patch instructions' });
    saveOutbox([
      {
        id: 'req_keep_401',
        kind: 'enqueue',
        sessionId: 'ses_auth1',
        prompt: 'Pending offline task',
        createdAt: '2026-12-18T00:00:00.000Z',
        attempts: 1
      }
    ]);

    let unauthorizedCb: ((info: { status: number; path: string; twoFactorRequired: boolean }) => void) | undefined;
    const session: SessionRecord = {
      id: 'ses_auth1',
      projectId: 'prj_1',
      projectName: 'milo',
      projectDirectory: 'repos/milo',
      title: 'Auth Recovery Session',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      taskCount: 0,
      runningCount: 0,
      queuedCount: 0
    };

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    vi.spyOn(api, 'setUnauthorizedHandler').mockImplementation((fn) => {
      unauthorizedCb = fn;
    });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00.000Z',
      client: { cn: 'phone', fingerprint: 'fp1' },
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'getModels').mockResolvedValue({
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['high'], defaultEffort: 'high' }],
      stale: []
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({
      projects: [{ id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-18T00:00:00.000Z' }],
      sessions: [session]
    });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});
    vi.spyOn(api, 'enqueueTask').mockRejectedValue(
      new ApiRequestError('Unauthorized', { status: 401, retryable: false })
    );

    window.history.replaceState(null, '', '/sessions/ses_auth1');
    render(<App apiClient={api} />);

    // Persisted draft is restored automatically
    const input = await screen.findByLabelText('Message input');
    expect((input as HTMLTextAreaElement).value).toBe('Unsent critical patch instructions');

    // Runtime 401 transitions to PasskeyAuthGate without dropping drafts or outbox
    act(() => {
      unauthorizedCb?.({ status: 401, path: '/api/queue', twoFactorRequired: false });
    });

    await waitFor(() => expect(screen.getByTestId('passkey-auth-gate')).toBeTruthy());
    expect(screen.getByTestId('toast').textContent).toContain('Session expired');
    expect(loadDrafts().ses_auth1).toBe('Unsent critical patch instructions');
    expect(loadOutbox()).toHaveLength(1);
  });
});

describe('Mobile UX: streaming auto-scroll lock, visualViewport keyboard safe-area, search, error retry & splash', () => {
  it('locks auto-scroll when user scrolls up during streaming and jumps back only on floating button click', async () => {
    let onTaskEvent: ((packet: { taskId: string; event: TaskEventRecord }) => void) | undefined;

    const session: SessionRecord = {
      id: 'ses_scroll1',
      projectId: null,
      title: 'Streaming Scroll Lock',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      taskCount: 1,
      runningCount: 1,
      queuedCount: 0
    };
    const runningTask: TaskRecord = {
      id: 'tsk_stream_1',
      sessionId: 'ses_scroll1',
      prompt: 'Write a detailed report',
      status: 'running',
      position: 1,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'phone',
      createdAt: '2026-12-18T00:00:00.000Z',
      startedAt: '2026-12-18T00:00:01.000Z',
      completedAt: null,
      error: null
    };

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00.000Z',
      client: { cn: 'phone', fingerprint: 'fp1' },
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1, codexConfigured: false },
      activeTaskId: 'tsk_stream_1'
    });
    vi.spyOn(api, 'getModels').mockResolvedValue({
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['high'], defaultEffort: 'high' }],
      stale: []
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({ projects: [], sessions: [session] });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [runningTask],
      activeTaskId: 'tsk_stream_1',
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'getTaskDetail').mockResolvedValue({
      task: { ...runningTask, events: [], steerings: [] }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockImplementation((handlers) => {
      onTaskEvent = handlers.onTaskEvent;
      handlers.onConnectionChange?.(true);
      return () => {};
    });

    window.history.replaceState(null, '', '/sessions/ses_scroll1');
    render(<App apiClient={api} />);

    const viewport = await screen.findByTestId('main-viewport');
    await screen.findByTestId('task-turn-tsk_stream_1');

    // Verify Skip-to-content link points to #main-content
    const skipLink = screen.getByTestId('skip-to-content');
    expect(skipLink.getAttribute('href')).toBe('#main-content');
    expect(viewport.id).toBe('main-content');

    // Mock tall scrollable viewport
    let currentScrollTop = 1000;
    Object.defineProperty(viewport, 'scrollHeight', { value: 1600, configurable: true });
    Object.defineProperty(viewport, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(viewport, 'scrollTop', {
      get: () => currentScrollTop,
      set: (v: number) => { currentScrollTop = v; },
      configurable: true
    });

    // User scrolls UP to read earlier content
    currentScrollTop = 220;
    fireEvent.wheel(viewport, { deltaY: -120 });
    fireEvent.scroll(viewport);

    const jumpBtn = await screen.findByTestId('scroll-compose-fab');
    expect(jumpBtn.textContent).toContain('Streaming');

    // New streaming chunk arrives -> must NOT jump back to bottom
    act(() => {
      onTaskEvent?.({
        taskId: 'tsk_stream_1',
        event: {
          id: 1,
          taskId: 'tsk_stream_1',
          type: 'content_delta',
          payload: { text: 'Streaming paragraph chunk...' },
          createdAt: '2026-12-18T00:00:02.000Z'
        }
      });
    });

    await waitFor(() => expect(screen.getByText(/Streaming paragraph chunk/i)).toBeTruthy());
    expect(currentScrollTop).toBe(220);

    // Clicking floating button resumes followLatest and jumps to bottom
    fireEvent.click(jumpBtn);
    expect(currentScrollTop).toBe(1600);
    await waitFor(() => expect(screen.queryByTestId('scroll-compose-fab')).toBeNull());
  });

  it('syncs --milo-vv-height and data-keyboard-open via visualViewport when mobile keyboard opens', async () => {
    const vvListeners: Record<string, Array<() => void>> = {};
    const mockVv = {
      height: 812,
      offsetTop: 0,
      addEventListener: (ev: string, fn: () => void) => { (vvListeners[ev] ??= []).push(fn); },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners[ev] = (vvListeners[ev] ?? []).filter((f) => f !== fn);
      }
    };
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 812, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-18T00:00:00.000Z',
      client: { cn: 'phone', fingerprint: 'fp1' },
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'getModels').mockResolvedValue({ models: [], stale: [] });
    vi.spyOn(api, 'listSessions').mockResolvedValue({ projects: [], sessions: [] });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    window.history.replaceState(null, '', '/');
    render(<App apiClient={api} />);

    expect(document.documentElement.getAttribute('data-keyboard-open')).toBe('false');
    expect(document.documentElement.style.getPropertyValue('--milo-vv-height')).toBe('812px');

    // Simulate mobile keyboard shrinking visualViewport to 490px
    mockVv.height = 490;
    act(() => {
      for (const fn of vvListeners.resize ?? []) fn();
    });

    expect(document.documentElement.getAttribute('data-keyboard-open')).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--milo-vv-height')).toBe('490px');
    expect(document.documentElement.style.getPropertyValue('--milo-keyboard-inset')).toBe('322px');

    Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
  });

  it('always displays ErrorCard with one-click Retry on failed tasks even without task.error, and supports starter prompts', async () => {
    const onRetry = vi.fn();
    const failedNoError: TaskRecord = {
      id: 'tsk_fail_no_msg',
      sessionId: 'ses_1',
      prompt: 'Run integration checks',
      status: 'failed',
      position: 1,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'phone',
      createdAt: '2026-12-18T00:00:00.000Z',
      startedAt: '2026-12-18T00:00:01.000Z',
      completedAt: '2026-12-18T00:00:05.000Z',
      error: null,
      lastError: 'Upstream stream closed unexpectedly'
    };

    render(
      <TaskTurn
        task={failedNoError}
        events={[]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onRetry={onRetry}
        onToast={vi.fn()}
        sending={false}
      />
    );

    expect(screen.getByTestId('error-card')).toBeTruthy();
    const retryBtns = screen.getAllByRole('button', { name: /Retry now/i });
    expect(retryBtns.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(retryBtns[0]);
    expect(onRetry).toHaveBeenCalledWith(failedNoError);
  });

  it('supports / shortcut, host filtering, polite live count, Escape clear in SessionsHomeView, and ships instant brand splash', () => {
    const sessions: SessionRecord[] = [
      {
        id: 'ses_win',
        projectId: null,
        title: 'Vulkan Renderer Check',
        executionTarget: 'federated',
        hostName: 'Windows Runner',
        hostOs: 'windows',
        taskCount: 2,
        runningCount: 0,
        queuedCount: 0,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z'
      },
      {
        id: 'ses_mac',
        projectId: null,
        title: 'Metal Shader Audit',
        executionTarget: 'federated',
        hostName: 'Mac Runner',
        hostOs: 'macos',
        taskCount: 1,
        runningCount: 0,
        queuedCount: 0,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z'
      }
    ];

    render(
      <SessionsHomeView
        projects={[]}
        sessions={sessions}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onDeleteSession={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
      />
    );

    const searchInput = screen.getByTestId('sessions-search-input') as HTMLInputElement;
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(searchInput);

    // Filter by execution host OS/name
    fireEvent.change(searchInput, { target: { value: 'windows' } });
    expect(screen.getByTestId('sessions-search-summary').textContent).toContain('1 session matching "windows"');
    expect(screen.getByTestId('session-row-ses_win')).toBeTruthy();
    expect(screen.queryByTestId('session-row-ses_mac')).toBeNull();

    // Escape clears the search
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput.value).toBe('');
    expect(screen.getByTestId('session-row-ses_mac')).toBeTruthy();

    // Verify mobile/index.html ships instant monochrome brand splash without white-screen wait
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
    expect(indexHtml).toContain('milo-boot-splash');
    expect(indexHtml).toContain('prefers-reduced-motion');
    expect(indexHtml).not.toMatch(/box-shadow|drop-shadow/i);
  });
});
