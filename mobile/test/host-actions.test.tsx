import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiClient, type HostActionRecord } from '../src/api/client';
import { HostActionsSheet } from '../src/components/HostActionsSheet';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_ACTIONS: HostActionRecord[] = [
  {
    id: 'hst_aaa111',
    dedupeKey: 'wrapup-gcs-wif-binding',
    sessionId: 'ses_1',
    taskId: 'tsk_1',
    project: 'wrapup',
    category: 'gcp-iam',
    title: 'Bind WIF for wrapup',
    reason: 'Sandbox cannot run gcloud IAM admin commands',
    instructions: 'Run binding command from workstation',
    command: 'gcloud iam service-accounts add-iam-policy-binding ...',
    priority: 'high',
    status: 'pending',
    resolutionNote: null,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    resolvedAt: null
  },
  {
    id: 'hst_bbb222',
    dedupeKey: 'workstation-upped-sync',
    sessionId: null,
    taskId: null,
    project: 'upped',
    category: 'workstation',
    title: 'Sync upped on workstation',
    reason: 'Local binary update',
    instructions: 'Run upped pull',
    command: null,
    priority: 'low',
    status: 'done',
    resolutionNote: 'Done',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    resolvedAt: '2026-12-16T01:00:00.000Z'
  }
];

describe('HostActionsSheet and DaemonApiClient host actions', () => {
  it('renders pending actions, copies commands, filters All, and invokes status updates', async () => {
    const onClose = vi.fn();
    const onUpdateStatus = vi.fn().mockResolvedValue(undefined);
    const onCopyCommand = vi.fn();

    const { rerender } = render(
      <HostActionsSheet
        open={false}
        actions={SAMPLE_ACTIONS}
        onClose={onClose}
        onUpdateStatus={onUpdateStatus}
        onCopyCommand={onCopyCommand}
      />
    );
    expect(screen.queryByTestId('host-actions-sheet')).toBeNull();

    rerender(
      <HostActionsSheet
        open={true}
        actions={SAMPLE_ACTIONS}
        onClose={onClose}
        onUpdateStatus={onUpdateStatus}
        onCopyCommand={onCopyCommand}
      />
    );

    expect(screen.getByTestId('host-actions-sheet')).toBeTruthy();
    expect(screen.getByText('Bind WIF for wrapup')).toBeTruthy();
    expect(screen.queryByText('Sync upped on workstation')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Copy command/i }));
    expect(onCopyCommand).toHaveBeenCalledWith('gcloud iam service-accounts add-iam-policy-binding ...');

    fireEvent.click(screen.getByRole('button', { name: /Mark Done/i }));
    await waitFor(() => expect(onUpdateStatus).toHaveBeenCalledWith('hst_aaa111', 'done'));

    fireEvent.click(screen.getByRole('button', { name: /Dismiss/i }));
    await waitFor(() => expect(onUpdateStatus).toHaveBeenCalledWith('hst_aaa111', 'dismissed'));

    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/i }));
    expect(screen.getByText('Sync upped on workstation')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Reopen/i }));
    await waitFor(() => expect(onUpdateStatus).toHaveBeenCalledWith('hst_bbb222', 'pending'));

    rerender(
      <HostActionsSheet
        open={true}
        actions={[]}
        onClose={onClose}
        onUpdateStatus={onUpdateStatus}
        onCopyCommand={onCopyCommand}
      />
    );
    expect(screen.getByTestId('host-actions-empty')).toBeTruthy();
  });

  it('calls /api/host-actions REST endpoints and handles SSE host_actions_updated', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ actions: SAMPLE_ACTIONS, action: SAMPLE_ACTIONS[0], deleted: 'hst_aaa111', pendingCount: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'key-1' });
    const list = await api.listHostActions('pending');
    expect(list.pendingCount).toBe(1);
    await api.recordHostAction({ title: 'T', reason: 'R', instructions: 'I' });
    await api.updateHostAction('hst_aaa111', { status: 'done', resolutionNote: 'OK' });
    await api.deleteHostAction('hst_aaa111');
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const listeners = new Map<string, (e: MessageEvent) => void>();
    class MockEventSource {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener(name: string, cb: (e: MessageEvent) => void) {
        listeners.set(name, cb);
      }
      close() {}
    }
    vi.stubGlobal('EventSource', MockEventSource);
    const onHostActionsUpdated = vi.fn();
    const unsub = api.subscribeEvents({ onHostActionsUpdated });
    listeners.get('host_actions_updated')?.({
      data: JSON.stringify({ actions: SAMPLE_ACTIONS, pendingCount: 1 })
    } as MessageEvent);
    expect(onHostActionsUpdated).toHaveBeenCalledWith({ actions: SAMPLE_ACTIONS, pendingCount: 1 });
    unsub();
  });
});
