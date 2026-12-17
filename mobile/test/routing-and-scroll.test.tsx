import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonApiClient,
  type ProjectRecord,
  type SessionRecord,
  type TaskDetail,
  type TaskRecord,
  type WorkspaceEntry
} from '../src/api/client';
import { App } from '../src/App';
import {
  buildDocumentTitle,
  formatAppRoute,
  isValidSessionId,
  normalizeWorkspacePath,
  parentWorkspacePath,
  parseAppRoute,
  routesEqual,
  routeScrollKey
} from '../src/utils/router';
import { ScrollPositionStore } from '../src/utils/scrollRestore';

function createRoutingMockApi() {
  const projects: ProjectRecord[] = [
    { id: 'prj_1', name: 'Milo', directory: 'repos/milo', createdAt: '2026-12-17T00:00:00Z' }
  ];
  const sessions: SessionRecord[] = [
    {
      id: 'ses_1',
      projectId: 'prj_1',
      projectName: 'Milo',
      projectDirectory: 'repos/milo',
      title: 'Workspace Audit',
      createdAt: '2026-12-17T00:00:00Z',
      updatedAt: '2026-12-17T01:00:00Z',
      taskCount: 2,
      runningCount: 0,
      queuedCount: 0
    },
    {
      id: 'ses_2',
      projectId: null,
      projectName: 'General',
      projectDirectory: '',
      title: 'Quick Brainstorm',
      createdAt: '2026-12-17T00:10:00Z',
      updatedAt: '2026-12-17T00:30:00Z',
      taskCount: 1,
      runningCount: 0,
      queuedCount: 0
    }
  ];
  const tasks: TaskRecord[] = [
    {
      id: 'tsk_1',
      sessionId: 'ses_1',
      prompt: 'Inspect router and explorer',
      status: 'completed',
      position: 0,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'desktop',
      createdAt: '2026-12-17T00:05:00Z',
      startedAt: '2026-12-17T00:05:01Z',
      completedAt: '2026-12-17T00:05:10Z',
      error: null
    }
  ];
  const details: Record<string, TaskDetail> = {
    tsk_1: {
      ...tasks[0],
      events: [
        {
          id: 1,
          taskId: 'tsk_1',
          seq: 1,
          type: 'content_delta',
          payload: { text: 'Checked [app.ts](workspace://src/app.ts) successfully.' },
          createdAt: '2026-12-17T00:05:05Z'
        }
      ],
      steerings: []
    }
  };
  const entriesByDir: Record<string, WorkspaceEntry[]> = {
    '': [
      { name: 'src', path: 'src', kind: 'directory', mimeType: 'inode/directory', size: 0, mtime: '2026-12-17T00:00:00Z' },
      { name: 'demo.png', path: 'media/demo.png', kind: 'image', mimeType: 'image/png', size: 1024, mtime: '2026-12-17T00:00:00Z' }
    ],
    src: [
      { name: 'app.ts', path: 'src/app.ts', kind: 'code', mimeType: 'text/typescript', size: 120, mtime: '2026-12-17T00:00:00Z', language: 'typescript' }
    ]
  };
  const allEntries: WorkspaceEntry[] = [...entriesByDir[''], ...entriesByDir['src']];

  const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'test-key' });
  vi.spyOn(api, 'getModels').mockResolvedValue({
    stale: [],
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', isDefault: true }]
  });
  vi.spyOn(api, 'getStatus').mockResolvedValue({
    status: 'ok',
    startedAt: '2026-12-17T00:00:00Z',
    client: { cn: 'desktop', fingerprint: 'fp_test' },
    vault: { unlocked: true, unlockedBy: 'desktop', unlockedAt: '2026-12-17T00:00:00Z', authorizedClients: 1, codexConfigured: true },
    activeTaskId: null
  });
  vi.spyOn(api, 'listSessions').mockResolvedValue({ projects, sessions });
  vi.spyOn(api, 'listQueue').mockResolvedValue({
    tasks,
    activeTaskId: null,
    vault: { unlocked: true, unlockedBy: 'desktop', unlockedAt: '2026-12-17T00:00:00Z', authorizedClients: 1 }
  });
  vi.spyOn(api, 'getTaskDetail').mockImplementation(async (id) => ({ task: details[id] ?? details.tsk_1 }));
  vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
  vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
  vi.spyOn(api, 'listFiles').mockImplementation(async (dirPath = '') => ({
    path: dirPath,
    entries: entriesByDir[dirPath] ?? entriesByDir['']
  }));
  vi.spyOn(api, 'statFile').mockImplementation(async (relPath) => {
    const found = allEntries.find((e) => e.path === relPath);
    if (!found) throw new Error(`Not found: ${relPath}`);
    return { entry: found };
  });
  vi.spyOn(api, 'readTextFile').mockImplementation(async (relPath) => {
    const entry = allEntries.find((e) => e.path === relPath) ?? entriesByDir.src[0];
    return { entry, content: 'export const ok = true;\n' };
  });
  vi.spyOn(api, 'subscribeEvents').mockImplementation((handlers) => {
    handlers.onConnectionChange?.(true);
    return () => {};
  });
  return api;
}

function mockScrollMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
}

describe('URL path router and scroll position store', () => {
  it('parses, formats, normalizes, and titles all Milo URL routes safely', () => {
    expect(parseAppRoute({ pathname: '/' })).toEqual({ tab: 'sessions', sessionId: null, filePath: null });
    expect(parseAppRoute({ pathname: '/sessions/' })).toEqual({ tab: 'sessions', sessionId: null, filePath: null });
    expect(parseAppRoute({ pathname: '/sessions/ses_abc123' })).toEqual({
      tab: 'sessions',
      sessionId: 'ses_abc123',
      filePath: null
    });
    expect(parseAppRoute({ pathname: '/sessions/ses_abc123/files' })).toEqual({
      tab: 'files',
      sessionId: 'ses_abc123',
      filePath: null
    });
    expect(parseAppRoute({ pathname: '/sessions/ses_abc123/files/repos/milo/src/App.upx' })).toEqual({
      tab: 'files',
      sessionId: 'ses_abc123',
      filePath: 'repos/milo/src/App.upx'
    });
    expect(parseAppRoute({ pathname: '/files/docs/%EA%B0%80%EC%9D%B4%EB%93%9C%201.md' })).toEqual({
      tab: 'files',
      sessionId: null,
      filePath: 'docs/가이드 1.md'
    });
    expect(parseAppRoute({ pathname: '/', hash: '#session=ses_legacy_9' })).toEqual({
      tab: 'sessions',
      sessionId: 'ses_legacy_9',
      filePath: null
    });
    expect(parseAppRoute({ pathname: '/enroll', hash: '#code=secret' })).toEqual({
      tab: 'sessions',
      sessionId: null,
      filePath: null
    });
    // Reject traversal segments & invalid session IDs
    expect(parseAppRoute({ pathname: '/files/../etc/passwd' })).toEqual({
      tab: 'files',
      sessionId: null,
      filePath: 'etc/passwd'
    });
    expect(parseAppRoute({ pathname: '/sessions/not_valid' })).toEqual({
      tab: 'sessions',
      sessionId: null,
      filePath: null
    });
    expect(parseAppRoute({ pathname: '/unknown/route' })).toEqual({
      tab: 'sessions',
      sessionId: null,
      filePath: null
    });

    expect(formatAppRoute({ tab: 'sessions', sessionId: null, filePath: null })).toBe('/');
    expect(formatAppRoute({ tab: 'sessions', sessionId: 'ses_1', filePath: null })).toBe('/sessions/ses_1');
    expect(formatAppRoute({ tab: 'files', sessionId: 'ses_1', filePath: null })).toBe('/sessions/ses_1/files');
    expect(formatAppRoute({ tab: 'files', sessionId: 'ses_1', filePath: 'docs/가이드 1.md' })).toBe(
      '/sessions/ses_1/files/docs/%EA%B0%80%EC%9D%B4%EB%93%9C%201.md'
    );
    expect(formatAppRoute({ tab: 'files', sessionId: null, filePath: 'src/app.ts' })).toBe('/files/src/app.ts');

    expect(normalizeWorkspacePath(' /a/./b/../c/ ')).toBe('a/b/c');
    expect(normalizeWorkspacePath('')).toBeNull();
    expect(parentWorkspacePath('repos/milo/README.md')).toBe('repos/milo');
    expect(parentWorkspacePath('README.md')).toBeNull();
    expect(isValidSessionId('ses_1')).toBe(true);
    expect(isValidSessionId('bad')).toBe(false);

    const r1 = { tab: 'files' as const, sessionId: 'ses_1', filePath: 'src/app.ts' };
    const r2 = { tab: 'files' as const, sessionId: 'ses_1', filePath: '/src/app.ts/' };
    expect(routesEqual(r1, r2)).toBe(true);
    expect(routeScrollKey(r1)).toBe('/sessions/ses_1/files/src/app.ts');

    expect(buildDocumentTitle({ tab: 'sessions', sessionId: null, filePath: null })).toBe('Milo');
    expect(buildDocumentTitle({ tab: 'sessions', sessionId: 'ses_1', filePath: null }, 'Audit')).toBe('Audit · Milo');
    expect(buildDocumentTitle({ tab: 'files', sessionId: 'ses_1', filePath: null }, 'Audit')).toBe('Files · Audit · Milo');
    expect(buildDocumentTitle({ tab: 'files', sessionId: 'ses_1', filePath: 'src/app.ts' }, 'Audit')).toBe(
      'app.ts · Audit · Milo'
    );
    expect(buildDocumentTitle({ tab: 'files', sessionId: null, filePath: 'src/app.ts' })).toBe('app.ts · Files · Milo');
    expect(buildDocumentTitle({ tab: 'files', sessionId: null, filePath: null })).toBe('Files · Milo');
  });

  it('persists, restores, clamps, and evicts entries in ScrollPositionStore', () => {
    const store = new ScrollPositionStore(true);
    store.save('/', 420);
    store.save('/sessions/ses_1', -15, false);
    expect(store.get('/')?.scrollTop).toBe(420);
    expect(store.get('/sessions/ses_1')).toMatchObject({ scrollTop: 0, followLatest: false });

    // Hydrates from sessionStorage in a fresh store instance
    const rehydrated = new ScrollPositionStore(true);
    expect(rehydrated.get('/')?.scrollTop).toBe(420);
    expect(rehydrated.get('/sessions/ses_1')?.followLatest).toBe(false);

    // LRU eviction beyond 100 entries
    for (let i = 0; i < 110; i += 1) {
      rehydrated.save(`/route/${i}`, i * 10);
    }
    expect(rehydrated.size()).toBe(100);
    expect(rehydrated.get('/route/0')).toBeNull();
    expect(rehydrated.get('/route/109')?.scrollTop).toBe(1090);

    rehydrated.delete('/route/109');
    expect(rehydrated.get('/route/109')).toBeNull();
    rehydrated.clear();
    expect(rehydrated.size()).toBe(0);

    // Handles malformed sessionStorage gracefully
    sessionStorage.setItem('milo_scroll_positions_v1', '{broken-json');
    const safeStore = new ScrollPositionStore(true);
    expect(safeStore.size()).toBe(0);
  });
});

describe('App URL path routing, File Explorer Back navigation, and Scroll Restoration', () => {
  it('syncs URL paths on Home <-> Session navigation and restores Home scroll on both in-app Back and browser Back/Forward', async () => {
    const user = userEvent.setup();
    const api = createRoutingMockApi();
    render(<App apiClient={api} />);

    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/');

    const viewport = screen.getByTestId('main-viewport');
    mockScrollMetrics(viewport, 1600, 600);
    viewport.scrollTop = 420;
    fireEvent.scroll(viewport);

    // Open session -> URL updates to /sessions/ses_1
    await user.click(screen.getByText('Workspace Audit'));
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1');
    expect(document.title).toBe('Workspace Audit · Milo');

    // Click in-app Back to sessions -> returns to / AND preserves Home scrollTop = 420
    await user.click(screen.getByRole('button', { name: 'Back to sessions' }));
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(viewport.scrollTop).toBe(420);

    // Scroll Home to 310, enter session again, then test native browser Back & Forward
    viewport.scrollTop = 310;
    fireEvent.scroll(viewport);
    await user.click(screen.getByText('Workspace Audit'));
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1');

    act(() => {
      window.history.back();
    });
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/');
    expect(viewport.scrollTop).toBe(310);

    act(() => {
      window.history.forward();
    });
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1');
  });

  it('provides Back to session button in File Explorer opened from Session View and restores session scroll position', async () => {
    const user = userEvent.setup();
    const api = createRoutingMockApi();
    render(<App apiClient={api} />);

    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    await user.click(screen.getByText('Workspace Audit'));
    await waitFor(() => expect(screen.getByTestId('task-turn-tsk_1')).toBeInTheDocument());

    // Simulate user scrolling UP in session view to read older messages
    const viewport = screen.getByTestId('main-viewport');
    mockScrollMetrics(viewport, 1400, 600);
    viewport.scrollTop = 180;
    fireEvent.scroll(viewport);
    await waitFor(() => expect(screen.getByTestId('scroll-compose-fab')).toBeInTheDocument());

    // Tap Files button in session header -> URL becomes /sessions/ses_1/files and Back to session button is visible
    await user.click(screen.getByRole('button', { name: 'Open files' }));
    await waitFor(() => expect(screen.getByTestId('explorer-view')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1/files');
    expect(screen.getByTestId('back-to-session-btn')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to session' })).toBeInTheDocument();

    // Browse deeper into src/ -> URL updates to /sessions/ses_1/files/src
    await user.click(screen.getByTestId('file-row-src'));
    await waitFor(() => expect(window.location.pathname).toBe('/sessions/ses_1/files/src'));
    await waitFor(() => expect(screen.getByTestId('file-row-app.ts')).toBeInTheDocument());

    // Open src/app.ts -> URL updates to /sessions/ses_1/files/src/app.ts
    await user.click(screen.getByTestId('file-row-app.ts'));
    await waitFor(() => expect(screen.getByTestId('file-viewer')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1/files/src/app.ts');

    // Top-bar Back to session button jumps straight back to /sessions/ses_1 AND restores scrollTop = 180 (not 0 or 1400!)
    await user.click(screen.getByTestId('back-to-session-btn'));
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    await waitFor(() => expect(window.location.pathname).toBe('/sessions/ses_1'));
    expect(viewport.scrollTop).toBe(180);
    expect(screen.getByTestId('scroll-compose-fab')).toBeInTheDocument();
  });

  it('restores File Explorer scroll position when returning from a file viewer and supports standalone subfolder Back button', async () => {
    const user = userEvent.setup();
    const api = createRoutingMockApi();
    window.history.replaceState(null, '', '/files');
    render(<App apiClient={api} />);

    await waitFor(() => expect(screen.getByTestId('explorer-view')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('file-row-demo.png')).toBeInTheDocument());

    const viewport = screen.getByTestId('main-viewport');
    mockScrollMetrics(viewport, 1500, 600);
    viewport.scrollTop = 340;
    fireEvent.scroll(viewport);

    // Open image file -> URL updates to /files/media/demo.png
    await user.click(screen.getByTestId('file-row-demo.png'));
    await waitFor(() => expect(screen.getByTestId('image-viewer')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/files/media/demo.png');

    // Click Back to files -> returns to /files and restores scrollTop = 340
    await user.click(screen.getByRole('button', { name: 'Back to files' }));
    await waitFor(() => expect(screen.getByTestId('explorer-view')).toBeInTheDocument());
    await waitFor(() => expect(window.location.pathname).toBe('/files'));
    expect(viewport.scrollTop).toBe(340);

    // Enter subfolder src -> top bar shows Back to parent folder button
    await user.click(screen.getByTestId('file-row-src'));
    await waitFor(() => expect(window.location.pathname).toBe('/files/src'));
    expect(screen.getByTestId('explorer-back-btn')).toBeInTheDocument();

    await user.click(screen.getByTestId('explorer-back-btn'));
    await waitFor(() => expect(window.location.pathname).toBe('/files'));
    expect(screen.queryByTestId('explorer-back-btn')).toBeNull();
  });

  it('supports direct deep-link URLs for session files and missing sessions cleanly', async () => {
    const user = userEvent.setup();
    const api = createRoutingMockApi();

    // 1. Direct deep link to a file inside a session
    window.history.replaceState(null, '', '/sessions/ses_1/files/src/app.ts');
    const first = render(<App apiClient={api} />);
    await waitFor(() => expect(screen.getByTestId('code-editor')).toBeInTheDocument());
    expect(screen.getByTestId('back-to-session-btn')).toBeInTheDocument();

    // Deep link has no prior in-app history -> Back to session pushes /sessions/ses_1 cleanly
    await user.click(screen.getByTestId('back-to-session-btn'));
    await waitFor(() => expect(screen.getByTestId('agent-stream')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/sessions/ses_1');
    first.unmount();

    // 2. Direct deep link to a nonexistent session shows Session not found + Back to sessions
    window.history.replaceState(null, '', '/sessions/ses_missing');
    render(<App apiClient={api} />);
    await waitFor(() => expect(screen.getByTestId('session-not-found')).toBeInTheDocument());
    await user.click(screen.getAllByRole('button', { name: 'Back to sessions' })[0]);
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/');
  });
});
