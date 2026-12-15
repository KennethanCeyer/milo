import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonApiClient, TaskRecord } from '../src/api/client';
import { AgentPicker } from '../src/components/AgentPicker';
import { DraftFiles, encodeFiles, WorkspaceImage } from '../src/components/Attachments';
import { EffortLevelBars, EffortSlider } from '../src/components/EffortSlider';
import { PushSettings } from '../src/components/PushSettings';
import { QueuePanel } from '../src/components/QueuePanel';
import { SettingsSheet } from '../src/components/SettingsSheet';
import { TapButton } from '../src/components/TapButton';
import { TaskTurn } from '../src/components/TaskTurn';
import { ThinkFoldView } from '../src/components/ThinkFoldView';
import * as haptics from '../src/utils/haptics';
import type { ActivityStep } from '../src/utils/taskStream';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).MiloNative;
  localStorage.clear();
});

describe('TapButton, AgentPicker, and EffortSlider in switch and standard modes', () => {
  it('handles TapButton in switch haptic mode (keyboard, click, checkbox change)', () => {
    vi.spyOn(haptics, 'hapticSupport').mockReturnValue('switch');
    const onClick = vi.fn();
    const { container } = render(<TapButton onClick={onClick}>Go</TapButton>);
    const btn = screen.getByRole('button', { name: 'Go' });
    fireEvent.click(btn);
    fireEvent.keyDown(btn, { key: 'Enter' });
    fireEvent.keyDown(btn, { key: ' ' });
    fireEvent.keyDown(btn, { key: 'Escape' });
    const checkbox = container.querySelector('input[type="checkbox"]')!;
    fireEvent.click(checkbox);
    expect(onClick.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('handles AgentPicker TouchPicker dialog in switch mode and keyboard/pointer in standard mode', () => {
    const models = [
      { id: 'codex:gpt-5', label: 'GPT-5', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'], defaultEffort: 'high' }
    ];
    const onChange = vi.fn();

    // Standard mode
    const { unmount } = render(
      <AgentPicker model="gemini-4-neon" models={models} onChange={onChange} connected={false} />
    );
    const select = screen.getByLabelText('Agent Model');
    fireEvent.pointerDown(select, { isPrimary: true, button: 0 });
    fireEvent.keyDown(select, { key: 'F4' });
    fireEvent.change(select, { target: { value: 'codex:gpt-5' } });
    expect(onChange).toHaveBeenCalledWith('codex:gpt-5');
    unmount();

    // Switch mode (TouchPicker)
    vi.spyOn(haptics, 'hapticSupport').mockReturnValue('switch');
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    });

    const onChange2 = vi.fn();
    const { container } = render(
      <AgentPicker model="gemini-4-neon" models={models} onChange={onChange2} connected={true} compact />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    const choice = screen.getByRole('button', { name: 'GPT-5' });
    fireEvent.click(choice);
    expect(onChange2).toHaveBeenCalledWith('codex:gpt-5');

    // Reopen dialog, then test backdrop click and close button
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close model picker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    const dialog = container.querySelector('dialog')!;
    fireEvent.click(dialog);
    expect(HTMLDialogElement.prototype.close).toHaveBeenCalled();
  });

  it('handles EffortSlider standard pointer drag and TouchTicks in switch mode', () => {
    const onChange = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <EffortSlider value="medium" efforts={['low', 'medium', 'high']} onChange={onChange} onClose={onClose} compact />
    );
    const range = screen.getByLabelText('Thinking effort level');
    fireEvent.pointerDown(range, { isPrimary: true, button: 0 });
    fireEvent.change(range, { target: { value: '2' } });
    fireEvent.pointerUp(range);
    fireEvent.keyDown(screen.getByTestId('effort-slider'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onChange).toHaveBeenCalledWith('high');
    expect(onClose).toHaveBeenCalled();
    unmount();

    // Switch mode with TouchTicks
    vi.spyOn(haptics, 'hapticSupport').mockReturnValue('switch');
    const onChange2 = vi.fn();
    const { container } = render(
      <EffortSlider value="low" efforts={['low', 'medium', 'high']} onChange={onChange2} />
    );
    const ticks = container.querySelectorAll<HTMLInputElement>('.effort-touch-tick');
    expect(ticks.length).toBe(3);
    const tick0 = ticks[0];
    tick0.setPointerCapture = vi.fn();
    vi.spyOn(tick0.parentElement!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 200,
      top: 0,
      height: 20,
      right: 200,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({})
    });
    const downEv = new Event('pointerdown', { bubbles: true });
    Object.defineProperties(downEv, { isPrimary: { value: true }, button: { value: 0 }, pointerId: { value: 1 }, clientX: { value: 0 } });
    const moveEv = new Event('pointermove', { bubbles: true });
    Object.defineProperties(moveEv, { pointerId: { value: 1 }, buttons: { value: 1 }, clientX: { value: 150 } });
    tick0.dispatchEvent(downEv);
    tick0.dispatchEvent(moveEv);
    fireEvent.lostPointerCapture(tick0);
    fireEvent.pointerCancel(tick0);

    // Direct toggle without drag
    const tick2 = ticks[2];
    tick2.setPointerCapture = vi.fn();
    const downEv2 = new Event('pointerdown', { bubbles: true });
    Object.defineProperties(downEv2, { isPrimary: { value: true }, button: { value: 0 }, pointerId: { value: 2 }, clientX: { value: 190 } });
    tick2.dispatchEvent(downEv2);
    fireEvent.click(tick2);
    expect(onChange2).toHaveBeenCalled();

    render(<EffortLevelBars value="auto" efforts={['low', 'high']} />);
  });
});

describe('Attachments helpers and components', () => {
  it('encodes files, renders DraftFiles with image/text thumbnails, and handles WorkspaceImage error fallback', async () => {
    const createObj = vi.fn(() => 'blob:preview');
    const revokeObj = vi.fn();
    URL.createObjectURL = createObj;
    URL.revokeObjectURL = revokeObj;

    const imgFile = new File(['abc'], 'photo.png', { type: 'image/png' });
    const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    const encoded = await encodeFiles([txtFile]);
    expect(encoded).toEqual([{ name: 'notes.txt', data: btoa('hello') }]);

    const update = vi.fn();
    const { rerender, unmount } = render(<DraftFiles files={[]} update={update} disabled={false} />);
    rerender(<DraftFiles files={[imgFile, txtFile]} update={update} disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo.png' }));
    expect(update).toHaveBeenCalledWith([txtFile]);
    unmount();
    expect(revokeObj).toHaveBeenCalledWith('blob:preview');

    const open = vi.fn();
    const { container } = render(<WorkspaceImage path="img/a.png" label="a.png" open={open} />);
    const img = container.querySelector('img')!;
    fireEvent.error(img);
    const btn = screen.getByRole('button', { name: 'Open a.png' });
    expect(btn.className).toBe('file-link-chip');
    fireEvent.click(btn);
    expect(open).toHaveBeenCalledWith('img/a.png');
  });
});

describe('PushSettings native and web push flows', () => {
  it('handles native iOS notification bridge enable, disable, denied, and errors', async () => {
    const api = { pushInfo: vi.fn(), setPush: vi.fn() } as unknown as DaemonApiClient;
    const notifications = {
      getStatus: vi.fn().mockResolvedValue({ enabled: false, permission: 'prompt' }),
      enable: vi.fn().mockResolvedValue({ enabled: true, permission: 'granted' }),
      disable: vi.fn().mockResolvedValue({ enabled: false, permission: 'granted' })
    };
    (window as unknown as Record<string, unknown>).MiloNative = {
      isNative: true,
      platform: 'ios',
      haptic: vi.fn(),
      selectionStart: vi.fn(),
      selectionChanged: vi.fn(),
      selectionEnd: vi.fn(),
      notifications
    };

    render(<PushSettings api={api} />);
    const toggleBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Enable' });
      expect(btn).not.toBeDisabled();
      return btn;
    });
    fireEvent.click(toggleBtn);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Turn off' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable' })).toBeInTheDocument());

    notifications.enable.mockResolvedValueOnce({ enabled: false, permission: 'denied' });
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Notifications are blocked'));

    notifications.enable.mockRejectedValueOnce(new Error('fail'));
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Could not update native notifications'));
  });

  it('handles web push subscribe, unsubscribe, and failures', async () => {
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const subObj = { toJSON: () => ({ endpoint: 'https://push.example/1' }), unsubscribe };
    const pushManager = {
      getSubscription: vi.fn().mockResolvedValue(null),
      subscribe: vi.fn().mockResolvedValue(subObj)
    };
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    Object.defineProperty(window, 'PushManager', { value: function () {}, configurable: true });
    Object.defineProperty(window, 'Notification', { value: { permission: 'granted' }, configurable: true });
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        register: vi.fn().mockResolvedValue({}),
        ready: Promise.resolve({ pushManager })
      },
      configurable: true
    });

    const api = {
      pushInfo: vi.fn().mockResolvedValue({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg', subscribed: false }),
      setPush: vi.fn().mockResolvedValue({})
    } as unknown as DaemonApiClient;

    render(<PushSettings api={api} />);
    const btn = await waitFor(() => {
      const el = screen.getByRole('button', { name: 'Enable' });
      expect(el).not.toBeDisabled();
      return el;
    });
    fireEvent.click(btn);
    await waitFor(() => expect(api.setPush).toHaveBeenCalledWith({ endpoint: 'https://push.example/1' }));

    pushManager.getSubscription.mockResolvedValueOnce(subObj);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(unsubscribe).toHaveBeenCalled());

    pushManager.subscribe.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Could not update notifications'));
  });
});

describe('TaskTurn and ThinkFoldView interactive actions', () => {
  const baseTask: TaskRecord = {
    id: 'task-1',
    sessionId: 'sess-1',
    prompt: 'Explain code',
    model: 'gemini-4-neon',
    effort: 'high',
    thinkingBudget: 10240,
    status: 'completed',
    clientCn: 'iphone',
    createdAt: '2026-12-14T10:00:00Z',
    startedAt: '2026-12-14T10:00:01Z',
    completedAt: '2026-12-14T10:00:05Z',
    attachments: [
      { name: 'shot.png', path: 'milo-uploads/shot.png', mime: 'image/png', size: 10, digest: 'abc' },
      { name: 'doc.txt', path: 'milo-uploads/doc.txt', mime: 'text/plain', size: 12, digest: 'def' }
    ]
  };

  it('exercises TaskTurn copy, retry, reuse, attachments, sources, and empty-answer notice', async () => {
    const onOpenFile = vi.fn();
    const onReuse = vi.fn();
    const onRetry = vi.fn();
    const onToast = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const { rerender } = render(
      <TaskTurn
        task={baseTask}
        events={[
          { id: 1, taskId: 'task-1', seq: 1, type: 'content_delta', payload: { text: 'Answer text' }, createdAt: '' },
          {
            id: 2,
            taskId: 'task-1',
            seq: 2,
            type: 'tool_result',
            payload: { tool: 'Google Search', result: { sources: [{ url: 'https://example.com', title: 'Example' }] } },
            createdAt: ''
          }
        ]}
        onOpenFile={onOpenFile}
        onReuse={onReuse}
        onRetry={onRetry}
        onToast={onToast}
        sending={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'doc.txt' }));
    expect(onOpenFile).toHaveBeenCalledWith('milo-uploads/doc.txt');

    fireEvent.click(screen.getByRole('button', { name: 'Copy response' }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Response copied'));

    writeText.mockRejectedValueOnce(new Error('blocked'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy response' }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Clipboard unavailable'));

    fireEvent.click(screen.getByRole('button', { name: 'Reuse prompt' }));
    expect(onReuse).toHaveBeenCalledWith(baseTask);

    // Failed task with ErrorCard and Retry button
    const failedTask: TaskRecord = { ...baseTask, status: 'failed', error: 'Network error' };
    rerender(
      <TaskTurn
        task={failedTask}
        events={[]}
        onOpenFile={onOpenFile}
        onReuse={onReuse}
        onRetry={onRetry}
        onToast={onToast}
        sending={false}
      />
    );
    const retryButtons = screen.getAllByRole('button', { name: /Retry now/ });
    retryButtons.forEach((b) => fireEvent.click(b));
    expect(onRetry).toHaveBeenCalledWith(failedTask);

    // Empty completed notice
    rerender(
      <TaskTurn
        task={baseTask}
        events={[]}
        onOpenFile={onOpenFile}
        onReuse={onReuse}
        onRetry={onRetry}
        onToast={onToast}
        sending={false}
      />
    );
    expect(screen.getByTestId('empty-answer-notice')).toBeInTheDocument();
  });

  it('exercises ThinkFoldView steps, detail toggle, copy command, path open, and scroll', async () => {
    const onOpenFile = vi.fn();
    const onToast = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const steps: ActivityStep[] = [
      { id: 's1', kind: 'steering', text: 'Keep going', state: 'done' },
      { id: 's2', kind: 'thought', text: 'Analyzing', state: 'done' },
      { id: 's3', kind: 'tool', toolName: 'Google Search', text: 'Google Search', state: 'done', summary: 'query' },
      { id: 's4', kind: 'tool', toolName: 'start_background_job', text: 'start_background_job', state: 'done' },
      { id: 's5', kind: 'tool', toolName: 'stop_background_job', text: 'stop_background_job', state: 'failed', timedOut: true },
      { id: 's6', kind: 'tool', toolName: 'wait_seconds', text: 'wait_seconds', state: 'failed', exitCode: 2 },
      { id: 's7', kind: 'tool', toolName: 'read_file', text: 'read_file', path: 'src/app.ts', state: 'done', durationMs: 120 },
      { id: 's8', kind: 'tool', toolName: 'git_pull', text: 'git_pull', state: 'done' },
      {
        id: 's9',
        kind: 'tool',
        toolName: 'run_command',
        text: 'Terminal',
        state: 'done',
        summary: 'npm test',
        command: 'npm test',
        cwd: 'repo',
        output: 'all passed'
      }
    ];

    render(
      <ThinkFoldView task={baseTask} events={[]} steps={steps} onOpenFile={onOpenFile} onToast={onToast} />
    );

    fireEvent.click(screen.getByRole('button', { name: /9 steps/i }));
    const log = screen.getByTestId('think-body');
    fireEvent.scroll(log);

    fireEvent.click(screen.getByRole('button', { name: /src\/app\.ts/ }));
    expect(onOpenFile).toHaveBeenCalledWith('src/app.ts');

    fireEvent.click(screen.getByRole('button', { name: /Terminal/ }));
    expect(screen.getByTestId('activity-detail-s9')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Command copied'));

    writeText.mockRejectedValueOnce(new Error('no clip'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Clipboard unavailable'));
  });
});

describe('SettingsSheet interactions', () => {
  it('handles refresh models, live search toggle, native profile importer, unlock/lock, and theme', async () => {
    const openProfileImporter = vi.fn();
    (window as unknown as Record<string, unknown>).MiloNative = {
      isNative: true,
      platform: 'ios',
      haptic: vi.fn(),
      selectionStart: vi.fn(),
      selectionChanged: vi.fn(),
      selectionEnd: vi.fn(),
      openProfileImporter,
      notifications: {
        getStatus: vi.fn().mockResolvedValue({ enabled: true, permission: 'granted' }),
        enable: vi.fn(),
        disable: vi.fn()
      }
    };

    const api = { pushInfo: vi.fn(), setPush: vi.fn() } as unknown as DaemonApiClient;
    const onClose = vi.fn();
    const onLiveSearch = vi.fn();
    const onSaveUnlockKey = vi.fn().mockResolvedValue(undefined);
    const onLockVault = vi.fn().mockResolvedValue(undefined);
    const onChangeModel = vi.fn();
    const onChangeTheme = vi.fn();
    const refresh = vi.fn().mockResolvedValue(undefined);
    const changeEffort = vi.fn();

    render(
      <SettingsSheet
        open={true}
        onClose={onClose}
        status={{
          client: { cn: 'iphone', fingerprint: 'a'.repeat(64) },
          vault: { unlocked: true, codexConfigured: true, codexServerLogin: false, clientCount: 1 },
          queue: { runningTaskId: null, queuedCount: 0 }
        }}
        unlockKey="init-key"
        api={api}
        liveSearch={false}
        onLiveSearch={onLiveSearch}
        selection={{
          model: 'gemini-4-neon',
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'], defaultEffort: 'high' }],
          efforts: ['low', 'high'],
          effort: 'high',
          loading: false,
          stale: ['codex'],
          changeModel: vi.fn(),
          changeEffort,
          refresh
        }}
        themePref="system"
        onSaveUnlockKey={onSaveUnlockKey}
        onLockVault={onLockVault}
        onChangeModel={onChangeModel}
        onChangeTheme={onChangeTheme}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    expect(refresh).toHaveBeenCalledWith(true);

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    expect(onLiveSearch).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: /Update \.mobileconfig Profile/ }));
    expect(openProfileImporter).toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Certificate Unlock Key'), { target: { value: 'new-key' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    expect(onSaveUnlockKey).toHaveBeenCalledWith('new-key');

    fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
    expect(onLockVault).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(onChangeTheme).toHaveBeenCalledWith('dark');
  });
});

describe('QueuePanel reorder, steer, empty, and inspect flows', () => {
  it('renders empty state and handles move up/down, steer, cancel, and inspect', async () => {
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const onSteer = vi.fn().mockResolvedValue(undefined);
    const onDeleteOrCancel = vi.fn().mockResolvedValue(undefined);
    const onInspectTask = vi.fn();

    const { rerender } = render(
      <QueuePanel
        tasks={[]}
        onReorder={onReorder}
        onSteer={onSteer}
        onDeleteOrCancel={onDeleteOrCancel}
        onInspectTask={onInspectTask}
      />
    );
    expect(screen.getByText('No task running')).toBeInTheDocument();
    expect(screen.getByText('Queue empty')).toBeInTheDocument();

    const mkTask = (id: string, status: TaskRecord['status'], position: number): TaskRecord => ({
      id,
      sessionId: 's1',
      prompt: `Task ${id}`,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      status,
      position,
      clientCn: 'iphone',
      createdAt: '2026-12-14T10:00:00Z'
    });

    rerender(
      <QueuePanel
        tasks={[
          mkTask('r1', 'running', 0),
          mkTask('q1', 'queued', 1),
          mkTask('q2', 'queued', 2),
          mkTask('c1', 'completed', 3)
        ]}
        onReorder={onReorder}
        onSteer={onSteer}
        onDeleteOrCancel={onDeleteOrCancel}
        onInspectTask={onInspectTask}
      />
    );

    const moveDownBtns = screen.getAllByRole('button', { name: 'Move down' });
    fireEvent.click(moveDownBtns[0]);
    expect(onReorder).toHaveBeenCalledWith(['q2', 'q1']);

    const moveUpBtns = screen.getAllByRole('button', { name: 'Move up' });
    fireEvent.click(moveUpBtns[1]);
    expect(onReorder).toHaveBeenCalledWith(['q2', 'q1']);

    const steerBtns = screen.getAllByRole('button', { name: /Steer/ });
    fireEvent.click(steerBtns[0]);
    fireEvent.change(screen.getByLabelText('Steer active task'), { target: { value: 'pivot now' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSteer).toHaveBeenCalledWith('r1', 'pivot now');

    // Queued task steer & delete
    fireEvent.click(steerBtns[1]);
    fireEvent.change(screen.getByLabelText('Attach steering note'), { target: { value: 'note q1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onSteer).toHaveBeenCalledWith('q1', 'note q1');

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete task' })[0]);
    expect(onDeleteOrCancel).toHaveBeenCalledWith('q1');

    // Completed task inspect (title + Open) and remove from history
    fireEvent.click(screen.getByRole('button', { name: 'Task c1' }));
    fireEvent.click(screen.getByRole('button', { name: /Open/ }));
    expect(onInspectTask).toHaveBeenCalledWith('c1');
    fireEvent.click(screen.getByRole('button', { name: 'Remove from history' }));
    expect(onDeleteOrCancel).toHaveBeenCalledWith('c1');
  });
});
