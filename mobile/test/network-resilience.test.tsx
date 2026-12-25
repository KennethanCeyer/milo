import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ApiRequestError, DaemonApiClient, isRetryableClientError, type TaskRecord } from '../src/api/client';
import { TaskTurn } from '../src/components/TaskTurn';
import { createClientRequestId, loadOutbox, saveOutbox } from '../src/utils/outbox';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Mobile network resilience, offline outbox, SSE auto-reconnect, and backoff UI', () => {
  it('classifies retryable network/5xx errors vs non-retryable 4xx errors and persists outbox', () => {
    expect(isRetryableClientError(new ApiRequestError('Network lost', { retryable: true }))).toBe(true);
    expect(isRetryableClientError(new ApiRequestError('Bad request', { status: 400, retryable: false }))).toBe(false);
    expect(isRetryableClientError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRetryableClientError(new Error('HTTP 503'))).toBe(true);
    expect(isRetryableClientError(new Error('Invalid model'))).toBe(false);

    const id = createClientRequestId();
    expect(id.startsWith('req_')).toBe(true);
    saveOutbox([
      {
        id,
        kind: 'enqueue',
        sessionId: 'ses_1',
        prompt: 'Finish deploy',
        createdAt: new Date().toISOString(),
        attempts: 1
      }
    ]);
    expect(loadOutbox()).toHaveLength(1);
    expect(loadOutbox()[0].id).toBe(id);
    saveOutbox([]);
    expect(loadOutbox()).toHaveLength(0);
  });

  it('queues requests in local outbox when offline and syncs with the exact same clientRequestId on recovery', async () => {
    const seenClientReqIds: string[] = [];
    let failEnqueue = true;

    const session = {
      id: 'ses_net1',
      projectId: 'prj_1',
      projectName: 'milo',
      projectDirectory: 'repos/milo',
      title: 'Resilience Test',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      taskCount: 0,
      runningCount: 0,
      queuedCount: 0
    };

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-16T00:00:00.000Z',
      client: { cn: 'phone', fingerprint: 'fp1' },
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'getModels').mockResolvedValue({
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['auto', 'medium', 'high'] }],
      stale: []
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({
      projects: [{ id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-16T00:00:00.000Z' }],
      sessions: [session]
    });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockImplementation((handlers) => {
      handlers.onConnectionChange?.(true);
      return () => {};
    });

    vi.spyOn(api, 'enqueueTask').mockImplementation(
      async (prompt, model, thinkingBudget, sessionId, effort, _attachments, _liveSearch, clientRequestId) => {
        if (clientRequestId) seenClientReqIds.push(clientRequestId);
        if (failEnqueue) {
          throw new ApiRequestError('Failed to fetch', { retryable: true });
        }
        return {
          task: {
            id: 'tsk_synced_1',
            sessionId: sessionId ?? 'ses_net1',
            prompt,
            status: 'queued',
            position: 1,
            model: model ?? 'gemini-4-neon',
            thinkingBudget: thinkingBudget ?? 4096,
            effort,
            clientCn: 'phone',
            clientRequestId,
            retryCount: 0,
            maxRetries: 20,
            nextRetryAt: null,
            createdAt: new Date().toISOString(),
            startedAt: null,
            completedAt: null,
            error: null
          }
        };
      }
    );

    window.location.hash = '#session=ses_net1';
    render(<App apiClient={api} />);

    const input = await screen.findByLabelText('Message input');
    fireEvent.change(input, { target: { value: 'Run migration even if LTE drops' } });
    fireEvent.submit(screen.getByTestId('composer-dock'));

    // Saved locally in outbox instead of losing the prompt
    await waitFor(() => expect(screen.getByTestId('offline-outbox-banner')).toBeTruthy());
    expect(loadOutbox()).toHaveLength(1);
    expect(seenClientReqIds).toHaveLength(1);

    // Network recovers -> clicking Sync now sends the exact same clientRequestId
    failEnqueue = false;
    fireEvent.click(screen.getByRole('button', { name: /Sync now/i }));

    await waitFor(() => expect(screen.queryByTestId('offline-outbox-banner')).toBeNull());
    expect(loadOutbox()).toHaveLength(0);
    expect(seenClientReqIds).toHaveLength(2);
    expect(seenClientReqIds[1]).toBe(seenClientReqIds[0]);
  });

  it('recreates closed EventSource instances automatically on online event', () => {
    const instances: MockEventSource[] = [];
    class MockEventSource {
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(_url: string) {
        instances.push(this);
      }
      addEventListener() {}
      close() {
        this.closed = true;
        this.readyState = 2;
      }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    const onConnectionChange = vi.fn();
    const unsub = api.subscribeEvents({ onConnectionChange });
    expect(instances).toHaveLength(1);

    // Simulate mobile browser closing EventSource permanently on network switch
    instances[0].readyState = 2;
    instances[0].onerror?.();
    expect(onConnectionChange).toHaveBeenCalledWith(false);

    // Online event immediately recreates EventSource
    window.dispatchEvent(new Event('online'));
    expect(instances).toHaveLength(2);

    unsub();
    expect(instances[1].closed).toBe(true);
  });

  it('renders automatic retry backoff card in TaskTurn and triggers onRetryNow', () => {
    const onRetryNow = vi.fn();
    const retryingTask: TaskRecord = {
      id: 'tsk_retry_1',
      sessionId: 'ses_1',
      prompt: 'Deploy release safely',
      status: 'queued',
      position: 1,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'phone',
      retryCount: 2,
      maxRetries: 20,
      nextRetryAt: new Date(Date.now() + 25_000).toISOString(),
      lastError: 'fetch failed (ECONNRESET)',
      createdAt: '2026-12-16T00:00:00.000Z',
      startedAt: null,
      completedAt: null,
      error: null
    };

    render(
      <TaskTurn
        task={retryingTask}
        events={[]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onRetryNow={onRetryNow}
        onToast={vi.fn()}
        sending={false}
      />
    );

    expect(screen.getByTestId('retry-backoff-tsk_retry_1')).toBeTruthy();
    expect(screen.getByText(/Auto-retrying \(2\/20\)/i)).toBeTruthy();
    expect(screen.getByText(/fetch failed \(ECONNRESET\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Retry now/i }));
    expect(onRetryNow).toHaveBeenCalledWith('tsk_retry_1');
  });

  it('renders unlimited retry progress without /0 when maxRetries is 0 and shows rate-limit label', () => {
    const unlimitedTask: TaskRecord = {
      id: 'tsk_retry_inf',
      sessionId: 'ses_1',
      prompt: 'Wait out AGY quota',
      status: 'queued',
      position: 1,
      model: 'agy:gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'phone',
      retryCount: 25,
      maxRetries: 0,
      nextRetryAt: new Date(Date.now() + 60_000).toISOString(),
      lastError: 'AGY rate limit or quota reached. Try again later.',
      createdAt: '2026-12-25T00:00:00.000Z',
      startedAt: null,
      completedAt: null,
      error: null
    };

    render(
      <TaskTurn
        task={unlimitedTask}
        events={[]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onRetryNow={vi.fn()}
        onToast={vi.fn()}
        sending={false}
      />
    );

    expect(screen.getByText('Retrying #25')).toBeTruthy();
    expect(screen.getByText(/Rate limit reached - Auto-retrying \(#25\)/i)).toBeTruthy();
  });
});
