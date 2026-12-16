import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonApiClient,
  type ProjectRecord,
  type SessionRecord,
  type TaskRecord
} from '../src/api/client';
import { App } from '../src/App';
import { InlineQueueSheet } from '../src/components/InlineQueueSheet';
import { QueuePanel } from '../src/components/QueuePanel';

function mkTask(id: string, prompt: string, status: TaskRecord['status'], position: number, sessionId = 'ses_1'): TaskRecord {
  return {
    id,
    sessionId,
    prompt,
    status,
    position,
    model: 'gemini-4-neon',
    thinkingBudget: 4096,
    clientCn: 'iphone',
    createdAt: '2026-12-16T10:00:00Z',
    startedAt: status === 'running' ? '2026-12-16T10:00:01Z' : null,
    completedAt: null,
    error: null
  };
}

function mockListGeometry(container: HTMLElement, ids: string[], topOffset = 100, rowHeight = 60, gap = 8) {
  const list = container.querySelector('[data-testid="queue-queued-list"]') as HTMLElement;
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue({
    top: topOffset,
    left: 0,
    right: 360,
    bottom: topOffset + ids.length * (rowHeight + gap),
    width: 360,
    height: ids.length * (rowHeight + gap),
    x: 0,
    y: topOffset,
    toJSON: () => ({})
  });
  ids.forEach((id, idx) => {
    const el = container.querySelector(`[data-testid="queue-item-${id}"]`) as HTMLElement;
    const top = topOffset + idx * (rowHeight + gap);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      top,
      left: 0,
      right: 360,
      bottom: top + rowHeight,
      width: 360,
      height: rowHeight,
      x: 0,
      y: top,
      toJSON: () => ({})
    });
  });
}

function firePointer(
  el: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  props: {
    pointerId?: number;
    pointerType?: string;
    button?: number;
    isPrimary?: boolean;
    clientY?: number;
  } = {}
) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(ev, {
    pointerId: { value: props.pointerId ?? 1 },
    pointerType: { value: props.pointerType ?? 'touch' },
    button: { value: props.button ?? 0 },
    isPrimary: { value: props.isPrimary ?? true },
    clientY: { value: props.clientY ?? 0 }
  });
  fireEvent(el, ev);
}

function queuedTitles(container: HTMLElement): string[] {
  const list = container.querySelector('[data-testid="queue-queued-list"]');
  if (!list) return [];
  return Array.from(list.querySelectorAll('[data-testid^="queue-item-"]')).map(
    (el) => el.getAttribute('data-testid')!.replace('queue-item-', '')
  );
}

describe('QueuePanel & InlineQueueSheet Pointer DnD, Priority, Accessibility, Rollback & SSE races', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('reorders queued tasks down and up via Pointer Events with haptics, drop indicator, and pointer capture', async () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const initial = [
      mkTask('r1', 'Active task', 'running', 0),
      mkTask('q1', 'First queued', 'queued', 1),
      mkTask('q2', 'Second queued', 'queued', 2),
      mkTask('q3', 'Third queued', 'queued', 3)
    ];

    try {
      const { container, rerender } = render(
        <QueuePanel
          tasks={initial}
          onReorder={onReorder}
          onSteer={vi.fn().mockResolvedValue(undefined)}
          onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
          onInspectTask={vi.fn()}
        />
      );

      mockListGeometry(container, ['q1', 'q2', 'q3']);
      const handleQ1 = screen.getByTestId('queue-drag-handle-q1');
      const setCapture = vi.fn();
      const releaseCapture = vi.fn();
      handleQ1.setPointerCapture = setCapture;
      handleQ1.releasePointerCapture = releaseCapture;

      // Ignore secondary mouse click and non-primary pointer
      firePointer(handleQ1, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 2, isPrimary: true, clientY: 130 });
      firePointer(handleQ1, 'pointerdown', { pointerId: 2, pointerType: 'touch', button: 0, isPrimary: false, clientY: 130 });
      expect(setCapture).not.toHaveBeenCalled();

      // Drag q1 (mid 130) down past q2 (mid 198) and q3 (mid 266) -> target index 2
      firePointer(handleQ1, 'pointerdown', { pointerId: 7, pointerType: 'touch', button: 0, isPrimary: true, clientY: 130 });
      expect(setCapture).toHaveBeenCalledWith(7);
      expect(screen.getByTestId('queue-item-q1')).toHaveAttribute('data-dragging', 'true');
      expect(vibrate).toHaveBeenCalledWith(10); // start pulse

      // Move to slot 1 then slot 2
      firePointer(handleQ1, 'pointermove', { pointerId: 7, clientY: 210 });
      expect(screen.getByTestId('queue-drop-indicator')).toBeInTheDocument();
      expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Position #2 of 3');

      firePointer(handleQ1, 'pointermove', { pointerId: 7, clientY: 280 });
      expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Position #3 of 3');
      expect(vibrate).toHaveBeenCalledWith(7); // step pulse

      // Drop
      firePointer(handleQ1, 'pointerup', { pointerId: 7, clientY: 280 });
      expect(releaseCapture).toHaveBeenCalledWith(7);
      expect(queuedTitles(container)).toEqual(['q2', 'q3', 'q1']); // optimistic immediate update
      await waitFor(() => expect(onReorder).toHaveBeenCalledWith(['q2', 'q3', 'q1']));

      // Sync props to new order and drag q1 back UP to slot 0
      rerender(
        <QueuePanel
          tasks={[
            mkTask('r1', 'Active task', 'running', 0),
            mkTask('q2', 'Second queued', 'queued', 1),
            mkTask('q3', 'Third queued', 'queued', 2),
            mkTask('q1', 'First queued', 'queued', 3)
          ]}
          onReorder={onReorder}
          onSteer={vi.fn().mockResolvedValue(undefined)}
          onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
          onInspectTask={vi.fn()}
        />
      );
      mockListGeometry(container, ['q2', 'q3', 'q1']);
      const handleQ1Again = screen.getByTestId('queue-drag-handle-q1');
      firePointer(handleQ1Again, 'pointerdown', { pointerId: 8, pointerType: 'mouse', button: 0, isPrimary: true, clientY: 266 });
      firePointer(handleQ1Again, 'pointermove', { pointerId: 8, clientY: 110 });
      expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Position #1 of 3');
      firePointer(handleQ1Again, 'pointerup', { pointerId: 8, clientY: 110 });
      await waitFor(() => expect(onReorder).toHaveBeenLastCalledWith(['q1', 'q2', 'q3']));
    } finally {
      Reflect.deleteProperty(navigator, 'vibrate');
    }
  });

  it('cancels drag on pointercancel, lostpointercapture, or Escape without closing InlineQueueSheet or reordering', () => {
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const tasks = [
      mkTask('q1', 'First', 'queued', 1),
      mkTask('q2', 'Second', 'queued', 2)
    ];

    const { container } = render(
      <InlineQueueSheet
        open={true}
        tasks={tasks}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onClose={onClose}
      />
    );
    mockListGeometry(container, ['q1', 'q2']);
    const handle = screen.getByTestId('queue-drag-handle-q1');

    // 1. pointercancel
    firePointer(handle, 'pointerdown', { pointerId: 3, pointerType: 'touch', button: 0, isPrimary: true, clientY: 130 });
    firePointer(handle, 'pointermove', { pointerId: 3, clientY: 210 });
    firePointer(handle, 'pointercancel', { pointerId: 3 });
    expect(screen.getByTestId('queue-item-q1')).not.toHaveAttribute('data-dragging');
    expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Reorder cancelled');
    expect(onReorder).not.toHaveBeenCalled();

    // 2. Escape cancels drag without closing BottomSheet
    firePointer(handle, 'pointerdown', { pointerId: 4, pointerType: 'mouse', button: 0, isPrimary: true, clientY: 130 });
    firePointer(handle, 'pointermove', { pointerId: 4, clientY: 210 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('queue-item-q1')).not.toHaveAttribute('data-dragging');
    expect(onClose).not.toHaveBeenCalled();
    expect(onReorder).not.toHaveBeenCalled();

    // 3. lostpointercapture cancels active drag
    firePointer(handle, 'pointerdown', { pointerId: 5, pointerType: 'touch', button: 0, isPrimary: true, clientY: 130 });
    firePointer(handle, 'lostpointercapture', { pointerId: 5 });
    expect(screen.getByTestId('queue-item-q1')).not.toHaveAttribute('data-dragging');

    // 4. Drop back on same slot is a no-op
    firePointer(handle, 'pointerdown', { pointerId: 6, pointerType: 'touch', button: 0, isPrimary: true, clientY: 130 });
    firePointer(handle, 'pointerup', { pointerId: 6, clientY: 132 });
    expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Kept task at position #1');
    expect(onReorder).not.toHaveBeenCalled();
  });

  it('auto-scrolls parent scroll container near top and bottom edges during drag', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const onReorder = vi.fn().mockResolvedValue(undefined);
    const tasks = [
      mkTask('q1', 'One', 'queued', 1),
      mkTask('q2', 'Two', 'queued', 2),
      mkTask('q3', 'Three', 'queued', 3)
    ];

    const { container } = render(
      <div className="wu-sheet-panel" data-testid="scroll-wrap" style={{ overflowY: 'auto', height: '200px' }}>
        <QueuePanel
          tasks={tasks}
          onReorder={onReorder}
          onSteer={vi.fn().mockResolvedValue(undefined)}
          onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
          onInspectTask={vi.fn()}
        />
      </div>
    );

    const scrollWrap = screen.getByTestId('scroll-wrap');
    Object.defineProperty(scrollWrap, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(scrollWrap, 'clientHeight', { value: 200, configurable: true });
    scrollWrap.scrollTop = 100;
    vi.spyOn(scrollWrap, 'getBoundingClientRect').mockReturnValue({
      top: 50,
      bottom: 250,
      left: 0,
      right: 360,
      width: 360,
      height: 200,
      x: 0,
      y: 50,
      toJSON: () => ({})
    });

    mockListGeometry(container, ['q1', 'q2', 'q3'], 60);
    const handle = screen.getByTestId('queue-drag-handle-q1');

    firePointer(handle, 'pointerdown', { pointerId: 9, pointerType: 'touch', button: 0, isPrimary: true, clientY: 90 });
    // Near bottom edge (bottom = 250, zone = 56 -> clientY 240 triggers downward scroll)
    firePointer(handle, 'pointermove', { pointerId: 9, clientY: 240 });
    act(() => {
      rafQueue.shift()?.(16);
    });
    expect(scrollWrap.scrollTop).toBeGreaterThan(100);

    // Near top edge (top = 50, zone = 56 -> clientY 60 triggers upward scroll)
    const afterDown = scrollWrap.scrollTop;
    firePointer(handle, 'pointermove', { pointerId: 9, clientY: 60 });
    act(() => {
      rafQueue.shift()?.(32);
    });
    expect(scrollWrap.scrollTop).toBeLessThan(afterDown);

    // Move back to middle stops auto-scroll cleanly
    firePointer(handle, 'pointermove', { pointerId: 9, clientY: 150 });
    firePointer(handle, 'pointercancel', { pointerId: 9 });
  });

  it('supports Move to top button and keyboard sorting (ArrowUp, ArrowDown, Home, End)', async () => {
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const tasks = [
      mkTask('q1', 'Alpha', 'queued', 1),
      mkTask('q2', 'Beta', 'queued', 2),
      mkTask('q3', 'Gamma', 'queued', 3)
    ];

    const { container } = render(
      <QueuePanel
        tasks={tasks}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );

    // Move to top on item #3 (q3)
    const moveToTopBtns = screen.getAllByRole('button', { name: 'Move to top' });
    expect(moveToTopBtns[0]).toBeDisabled();
    fireEvent.click(moveToTopBtns[2]);
    expect(queuedTitles(container)).toEqual(['q3', 'q1', 'q2']);
    expect(screen.getByTestId('queue-live-region')).toHaveTextContent('to top (#1)');
    await waitFor(() => expect(onReorder).toHaveBeenCalledWith(['q3', 'q1', 'q2']));

    // Keyboard ArrowDown on q1 handle (props still [q1, q2, q3] after optimistic settled)
    const handleQ1 = screen.getByTestId('queue-drag-handle-q1');
    fireEvent.keyDown(handleQ1, { key: 'ArrowDown' });
    await waitFor(() => expect(onReorder).toHaveBeenLastCalledWith(['q2', 'q1', 'q3']));

    // Keyboard End on q1 handle -> moves to bottom
    fireEvent.keyDown(handleQ1, { key: 'End' });
    await waitFor(() => expect(onReorder).toHaveBeenLastCalledWith(['q2', 'q3', 'q1']));

    // Keyboard ArrowUp on q3 handle
    const handleQ3 = screen.getByTestId('queue-drag-handle-q3');
    fireEvent.keyDown(handleQ3, { key: 'ArrowUp' });
    await waitFor(() => expect(onReorder).toHaveBeenLastCalledWith(['q1', 'q3', 'q2']));

    // Keyboard Home on q3 handle -> moves to top
    fireEvent.keyDown(handleQ3, { key: 'Home' });
    await waitFor(() => expect(onReorder).toHaveBeenLastCalledWith(['q3', 'q1', 'q2']));
  });

  it('optimistically updates order and safely rolls back with error alert + haptics on reorder failure', async () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    let rejectReorder!: (err: Error) => void;
    const onReorder = vi.fn().mockImplementation(
      () => new Promise<void>((_, reject) => { rejectReorder = reject; })
    );
    const onReorderError = vi.fn();

    const tasks = [
      mkTask('q1', 'First', 'queued', 1),
      mkTask('q2', 'Second', 'queued', 2),
      mkTask('q3', 'Third', 'queued', 3)
    ];

    try {
      const { container } = render(
        <QueuePanel
          tasks={tasks}
          onReorder={onReorder}
          onSteer={vi.fn().mockResolvedValue(undefined)}
          onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
          onInspectTask={vi.fn()}
          onReorderError={onReorderError}
        />
      );

      // Click Move to top on q3 -> immediately optimistic [q3, q1, q2]
      fireEvent.click(screen.getAllByRole('button', { name: 'Move to top' })[2]);
      expect(queuedTitles(container)).toEqual(['q3', 'q1', 'q2']);

      // Server fails -> rolls back to [q1, q2, q3]
      await act(async () => {
        rejectReorder(new Error('Database busy'));
      });

      await waitFor(() => expect(queuedTitles(container)).toEqual(['q1', 'q2', 'q3']));
      expect(screen.getByTestId('queue-reorder-error')).toHaveTextContent('Database busy');
      expect(onReorderError).toHaveBeenCalledWith('Database busy');
      expect(screen.getByTestId('queue-live-region')).toHaveTextContent('Restored previous order');
      expect(vibrate).toHaveBeenCalledWith(26); // error pulse
    } finally {
      Reflect.deleteProperty(navigator, 'vibrate');
    }
  });

  it('guards against SSE queue_updated races mid-drag (dragged item starts running or sibling leaves queue)', async () => {
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const tasks = [
      mkTask('q1', 'One', 'queued', 1),
      mkTask('q2', 'Two', 'queued', 2),
      mkTask('q3', 'Three', 'queued', 3)
    ];

    const { container, rerender } = render(
      <QueuePanel
        tasks={tasks}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    mockListGeometry(container, ['q1', 'q2', 'q3']);

    // Case 1: Dragging q1 when SSE promotes q1 -> running
    const handleQ1 = screen.getByTestId('queue-drag-handle-q1');
    firePointer(handleQ1, 'pointerdown', { pointerId: 10, pointerType: 'touch', button: 0, isPrimary: true, clientY: 130 });
    expect(screen.getByTestId('queue-item-q1')).toHaveAttribute('data-dragging', 'true');

    rerender(
      <QueuePanel
        tasks={[
          mkTask('q1', 'One', 'running', 1),
          mkTask('q2', 'Two', 'queued', 2),
          mkTask('q3', 'Three', 'queued', 3)
        ]}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    expect(screen.getByTestId('queue-live-region')).toHaveTextContent('no longer queued');
    expect(screen.getByTestId('queue-item-q1')).not.toHaveAttribute('data-dragging');
    expect(onReorder).not.toHaveBeenCalled();

    // Case 2: Dragging q3 while q2 starts running and q4 is newly enqueued via SSE mid-drag
    rerender(
      <QueuePanel
        tasks={[
          mkTask('q2', 'Two', 'queued', 1),
          mkTask('q3', 'Three', 'queued', 2),
          mkTask('q4', 'Four', 'queued', 3)
        ]}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    mockListGeometry(container, ['q2', 'q3', 'q4']);
    const handleQ3 = screen.getByTestId('queue-drag-handle-q3');
    firePointer(handleQ3, 'pointerdown', { pointerId: 11, pointerType: 'touch', button: 0, isPrimary: true, clientY: 198 });
    firePointer(handleQ3, 'pointermove', { pointerId: 11, clientY: 280 }); // targetIndex -> 2

    // Mid-drag SSE: q2 starts running, leaving [q3, q4]
    rerender(
      <QueuePanel
        tasks={[
          mkTask('q2', 'Two', 'running', 1),
          mkTask('q3', 'Three', 'queued', 2),
          mkTask('q4', 'Four', 'queued', 3)
        ]}
        onReorder={onReorder}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    // Drop q3 now -> clamped to index 1 in [q3, q4] => ['q4', 'q3'] (q2 NOT included!)
    firePointer(handleQ3, 'pointerup', { pointerId: 11, clientY: 280 });
    await waitFor(() => expect(onReorder).toHaveBeenCalledWith(['q4', 'q3']));
  });

  it('rolls back order and displays error toast in App + InlineQueueSheet when reorder API rejects', async () => {
    const user = userEvent.setup();
    const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'test-key' });
    const projects: ProjectRecord[] = [{ id: 'prj_1', name: 'Milo', directory: 'repos/milo', createdAt: '2026-12-16T09:00:00Z' }];
    const sessions: SessionRecord[] = [{
      id: 'ses_1',
      projectId: 'prj_1',
      projectName: 'Milo',
      projectDirectory: 'repos/milo',
      title: 'Queue Test',
      createdAt: '2026-12-16T09:00:00Z',
      updatedAt: '2026-12-16T09:00:00Z',
      taskCount: 3,
      runningCount: 1,
      queuedCount: 2
    }];
    const tasks: TaskRecord[] = [
      mkTask('r1', 'Running', 'running', 0, 'ses_1'),
      mkTask('q1', 'Queued A', 'queued', 1, 'ses_1'),
      mkTask('q2', 'Queued B', 'queued', 2, 'ses_1')
    ];

    vi.spyOn(api, 'getModels').mockResolvedValue({
      stale: [],
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['high'], defaultEffort: 'high', isDefault: true }]
    });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-16T09:00:00Z',
      client: { cn: 'iphone', fingerprint: 'abc' },
      vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-16T09:00:00Z', authorizedClients: 1 },
      activeTaskId: 'r1'
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({ projects, sessions });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [...tasks],
      activeTaskId: 'r1',
      vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-16T09:00:00Z', authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'getTaskDetail').mockResolvedValue({ task: { ...tasks[0], events: [], steerings: [] } });
    vi.spyOn(api, 'subscribeEvents').mockImplementation((handlers) => {
      handlers.onConnectionChange?.(true);
      return () => {};
    });
    vi.spyOn(api, 'reorderQueue').mockRejectedValueOnce(new Error('Reorder failed on server'));

    render(<App apiClient={api} />);
    await user.click(await screen.findByText('Queue Test'));
    await user.click(await screen.findByTestId('inline-queue-btn'));
    const sheet = await screen.findByTestId('inline-queue-sheet');

    // Click Move to top on Queued B -> API rejects -> rolls back and shows toast
    const topBtns = within(sheet).getAllByRole('button', { name: 'Move to top' });
    await user.click(topBtns[1]);

    await waitFor(() => expect(api.reorderQueue).toHaveBeenCalledWith(['q2', 'q1'], 'ses_1'));
    await waitFor(() => expect(within(sheet).getByTestId('queue-reorder-error')).toBeInTheDocument());
    expect(screen.getAllByText(/Reorder failed on server/i).length).toBeGreaterThan(0);

    // Order rolled back to [q1, q2]
    const items = within(sheet).getByTestId('queue-queued-list').querySelectorAll('[data-testid^="queue-item-"]');
    expect(items[0].getAttribute('data-testid')).toBe('queue-item-q1');
    expect(items[1].getAttribute('data-testid')).toBe('queue-item-q2');
  });
});
