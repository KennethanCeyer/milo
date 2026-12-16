import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonApiClient,
  type ProjectRecord,
  type SessionRecord,
  type TaskDetail,
  type TaskRecord,
  type WorkspaceEntry
} from '../src/api/client';
import { App } from '../src/App';
import { CodeEditorView } from '../src/components/CodeEditorView';
import { EffortSlider } from '../src/components/EffortSlider';
import { ErrorCard } from '../src/components/ErrorCard';
import { LiveRunIndicator } from '../src/components/LiveRunIndicator';
import { AudioPlayer, ImageViewer, VideoPlayer } from '../src/components/MediaViewers';
import { RichMessage } from '../src/components/RichMessage';
import { ThinkFoldView } from '../src/components/ThinkFoldView';
import { mergeEvents, summarizeEvents } from '../src/utils/taskStream';

function createMockApi() {
  const projects: ProjectRecord[] = [
    { id: 'prj_1', name: 'Backend', directory: 'src', createdAt: '2026-12-13T07:00:00Z' }
  ];

  const sessions: SessionRecord[] = [
    {
      id: 'ses_1',
      projectId: 'prj_1',
      projectName: 'Backend',
      projectDirectory: 'src',
      title: 'Workspace Audit',
      createdAt: '2026-12-13T07:50:00Z',
      updatedAt: '2026-12-13T08:00:00Z',
      taskCount: 4,
      runningCount: 1,
      queuedCount: 2
    }
  ];

  const tasks: TaskRecord[] = [
    {
      id: 'tsk_run',
      sessionId: 'ses_1',
      prompt: 'Analyze workspace files',
      status: 'running',
      position: 1,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'iphone',
      createdAt: '2026-12-13T08:00:00Z',
      startedAt: '2026-12-13T08:00:01Z',
      completedAt: null,
      error: null
    },
    {
      id: 'tsk_q1',
      sessionId: 'ses_1',
      prompt: 'Generate report',
      status: 'queued',
      position: 2,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'iphone',
      createdAt: '2026-12-13T08:00:05Z',
      startedAt: null,
      completedAt: null,
      error: null
    },
    {
      id: 'tsk_q2',
      sessionId: 'ses_1',
      prompt: 'Run final check',
      status: 'queued',
      position: 3,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'iphone',
      createdAt: '2026-12-13T08:00:08Z',
      startedAt: null,
      completedAt: null,
      error: null
    },
    {
      id: 'tsk_done',
      sessionId: 'ses_1',
      prompt: 'Previous build',
      status: 'completed',
      position: 0,
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      clientCn: 'iphone',
      createdAt: '2026-12-13T07:55:00Z',
      startedAt: '2026-12-13T07:55:01Z',
      completedAt: '2026-12-13T07:55:10Z',
      error: null
    }
  ];

  const details: Record<string, TaskDetail> = {
    tsk_run: {
      ...tasks[0],
      events: [
        { id: 1, taskId: 'tsk_run', seq: 1, type: 'thought_delta', payload: { text: 'Inspecting workspace code and media.' }, createdAt: '2026-12-13T08:00:01Z' },
        { id: 2, taskId: 'tsk_run', seq: 2, type: 'tool_call', payload: { name: 'read_file', args: { path: 'src/app.ts' } }, createdAt: '2026-12-13T08:00:02Z' },
        { id: 3, taskId: 'tsk_run', seq: 3, type: 'steering', payload: { content: 'Keep it concise' }, createdAt: '2026-12-13T08:00:03Z' },
        { id: 4, taskId: 'tsk_run', seq: 4, type: 'content_delta', payload: { text: 'Updated [app.ts](workspace://src/app.ts) and preview `media/demo.png`.' }, createdAt: '2026-12-13T08:00:04Z' }
      ],
      steerings: []
    },
    tsk_done: {
      ...tasks[3],
      events: [
        { id: 5, taskId: 'tsk_done', seq: 1, type: 'content_delta', payload: { text: 'Build succeeded.' }, createdAt: '2026-12-13T07:55:05Z' }
      ],
      steerings: []
    }
  };

  const entries: WorkspaceEntry[] = [
    { name: 'src', path: 'src', kind: 'directory', mimeType: 'inode/directory', size: 0, mtime: '2026-12-13T08:00:00Z' },
    { name: 'docs', path: 'docs', kind: 'directory', mimeType: 'inode/directory', size: 0, mtime: '2026-12-13T08:00:00Z' },
    { name: 'app.ts', path: 'src/app.ts', kind: 'code', mimeType: 'text/typescript', size: 120, mtime: '2026-12-13T08:00:00Z', language: 'typescript' },
    { name: 'demo.png', path: 'media/demo.png', kind: 'image', mimeType: 'image/png', size: 1024, mtime: '2026-12-13T08:00:00Z' },
    { name: 'tone.wav', path: 'media/tone.wav', kind: 'audio', mimeType: 'audio/wav', size: 4096, mtime: '2026-12-13T08:00:00Z' },
    { name: 'clip.mp4', path: 'media/clip.mp4', kind: 'video', mimeType: 'video/mp4', size: 8192, mtime: '2026-12-13T08:00:00Z' }
  ];

  const api = new DaemonApiClient({ baseUrl: '', unlockKey: 'test-unlock-key' });
  vi.spyOn(api, 'getModels').mockResolvedValue({ stale: [], models: [
    { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low','medium','high','xhigh','max','ultra','persistent'], defaultEffort: 'medium', isDefault: true },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low','medium','high','xhigh'], defaultEffort: 'high' },
    { id: 'gemini-4-argon', label: 'Gemini 4 Argon', efforts: ['low','medium','high'], defaultEffort: 'medium' }
  ] });
  vi.spyOn(api, 'getStatus').mockResolvedValue({
    status: 'ok',
    startedAt: '2026-12-13T07:00:00Z',
    client: { cn: 'iphone', fingerprint: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890' },
    vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-13T08:00:00Z', authorizedClients: 2, codexConfigured: true },
    activeTaskId: 'tsk_run'
  });
  vi.spyOn(api, 'listSessions').mockImplementation(async () => ({
    projects: [...projects],
    sessions: [...sessions]
  }));
  vi.spyOn(api, 'createProject').mockImplementation(async (name, directory) => {
    const p: ProjectRecord = { id: `prj_${projects.length + 1}`, name, directory, createdAt: '2026-12-13T08:10:00Z' };
    projects.push(p);
    return { project: p };
  });
  vi.spyOn(api, 'deleteProject').mockImplementation(async (id) => ({ deleted: id }));
  vi.spyOn(api, 'createSession').mockImplementation(async (projectId, title) => {
    const proj = projects.find((p) => p.id === projectId) ?? projects[0];
    const s: SessionRecord = {
      id: `ses_${sessions.length + 1}`,
      projectId: proj.id,
      projectName: proj.name,
      projectDirectory: proj.directory,
      title: title || 'New session',
      createdAt: '2026-12-13T08:11:00Z',
      updatedAt: '2026-12-13T08:11:00Z',
      taskCount: 0,
      runningCount: 0,
      queuedCount: 0
    };
    sessions.unshift(s);
    return { session: s };
  });
  vi.spyOn(api, 'deleteSession').mockImplementation(async (id) => ({ deleted: id }));
  vi.spyOn(api, 'makeDirectory').mockImplementation(async (relPath) => ({
    entry: { name: relPath.split('/').pop() ?? relPath, path: relPath, kind: 'directory', mimeType: 'inode/directory', size: 0, mtime: '2026-12-13T08:00:00Z' }
  }));
  vi.spyOn(api, 'listQueue').mockImplementation(async () => ({
    tasks: [...tasks],
    activeTaskId: 'tsk_run',
    vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-13T08:00:00Z', authorizedClients: 2 }
  }));
  vi.spyOn(api, 'getTaskDetail').mockImplementation(async (id) => ({
    task: details[id] ?? { ...tasks[0], id, events: [], steerings: [] }
  }));
  vi.spyOn(api, 'enqueueTask').mockImplementation(async (prompt, model, thinkingBudget, sessionId) => {
    const created: TaskRecord = {
      id: 'tsk_new',
      sessionId: sessionId ?? 'ses_1',
      prompt,
      status: 'queued',
      position: 4,
      model: model ?? 'gemini-4-neon',
      thinkingBudget: thinkingBudget ?? 4096,
      clientCn: 'iphone',
      createdAt: '2026-12-13T08:05:00Z',
      startedAt: null,
      completedAt: null,
      error: null
    };
    tasks.push(created);
    return { task: created };
  });
  vi.spyOn(api, 'reorderQueue').mockImplementation(async (orderedIds) => {
    orderedIds.forEach((id, i) => {
      const t = tasks.find((x) => x.id === id);
      if (t) t.position = i + 1;
    });
    return { tasks: [...tasks] };
  });
  vi.spyOn(api, 'steerTask').mockResolvedValue({
    steering: { id: 'str_1', taskId: 'tsk_run', content: 'Steered', applied: false, createdAt: '2026-12-13T08:02:00Z', appliedAt: null }
  });
  vi.spyOn(api, 'deleteOrCancelTask').mockResolvedValue({ action: 'deleted', taskId: 'tsk_q2' });
  vi.spyOn(api, 'unlockVault').mockResolvedValue({
    vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-13T08:00:00Z', authorizedClients: 2 }
  });
  vi.spyOn(api, 'lockVault').mockResolvedValue({
    vault: { unlocked: false, unlockedBy: null, unlockedAt: null, authorizedClients: 2 }
  });
  vi.spyOn(api, 'listFiles').mockResolvedValue({ path: '', entries });
  vi.spyOn(api, 'statFile').mockImplementation(async (p) => {
    const found = entries.find((e) => e.path === p) ?? entries[2];
    return { entry: found };
  });
  vi.spyOn(api, 'readTextFile').mockResolvedValue({
    entry: entries[2],
    content: 'export const version = 1;\n'
  });
  vi.spyOn(api, 'saveTextFile').mockResolvedValue({ entry: entries[2] });
  vi.spyOn(api, 'subscribeEvents').mockImplementation((handlers) => {
    handlers.onConnectionChange?.(true);
    return () => {};
  });

  return api;
}

describe('Milo App Components & Project/Session Flows', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('pulses once per tab change and respects the feedback setting immediately', async () => {
    const user = userEvent.setup();
    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    try {
      render(<App apiClient={createMockApi()} />);
      await screen.findByText('Workspace Audit');
      const nav = within(screen.getByRole('navigation', { name: 'Primary navigation' }));
      await user.click(nav.getByText('Files'));
      await user.click(nav.getByText('Files'));
      expect(vibrate.mock.calls).toEqual([[7]]);
      await user.click(nav.getByText('Sessions'));
      expect(vibrate.mock.calls).toEqual([[7], [7]]);
      await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
      await user.click(screen.getByRole('checkbox', { name: 'Haptics' }));
      vibrate.mockClear();
      await user.click(screen.getByRole('button', { name: 'Close' }));
      await user.click(nav.getByText('Files'));
      expect(vibrate).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, 'vibrate');
    }
  });

  it('toggles ThinkFoldView, opens file links from RichMessage, and expands ErrorCard details', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const task = (await createMockApi().listQueue()).tasks[3];
    render(
      <>
        <ThinkFoldView task={task} events={[]} onOpenFile={onOpen}
          steps={[{ id: 1, kind: 'thought', text: 'Reviewing changes' }]} />
        <RichMessage content={'Check [app.ts](workspace://src/app.ts)\n\n```ts\nconst x = 1;\n```'} onOpenFile={onOpen} />
        <ErrorCard error='{"error":{"code":400,"message":"Function call is missing a thought_signature"}}' />
      </>
    );

    expect(screen.queryByTestId('think-body')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Thought/i }));
    expect(screen.getByTestId('think-body')).toHaveTextContent('Reviewing changes');

    await user.click(screen.getByTestId('llm-file-link'));
    expect(onOpen).toHaveBeenCalledWith('src/app.ts');

    await user.click(screen.getByRole('button', { name: /Copy/i }));
    expect(screen.getByTestId('error-card')).toHaveTextContent('Invalid model request format');
    await user.click(screen.getByRole('button', { name: /Details/i }));
    expect(screen.getByTestId('error-detail')).toHaveTextContent('thought_signature');

    // EffortSlider + LiveRunIndicator phases
    const onEffort = vi.fn();
    render(
      <>
        <EffortSlider value="medium" onChange={onEffort} efforts={['off','low','medium','high','max']} compact />
        <LiveRunIndicator status="queued" startedAt={null} events={[]} />
        <LiveRunIndicator
          status="running"
          startedAt={new Date().toISOString()}
          events={[{ id: 1, taskId: 't', seq: 1, type: 'tool_call', payload: { name: 'git_pull' }, createdAt: '' }]}
        />
      </>
    );
    fireEvent.change(screen.getByLabelText('Thinking effort level'), { target: { value: '4' } });
    expect(onEffort).toHaveBeenCalledWith('max');
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } });
    expect(onEffort).toHaveBeenCalledWith('low');
    expect(screen.getByTestId('live-indicator-queued')).toBeInTheDocument();
    expect(screen.getByTestId('live-indicator-running')).toHaveTextContent('Running git_pull');
  });

  it('keeps live activity folded until requested, merges replayed events and retains the tail on completion', async () => {
    const api = createMockApi();
    const user = userEvent.setup();
    let stream!: Parameters<DaemonApiClient['subscribeEvents']>[0];
    vi.mocked(api.subscribeEvents).mockImplementation((handlers) => {
      stream = handlers;
      return () => {};
    });
    render(<App apiClient={api} />);
    await user.click(await screen.findByText('Workspace Audit'));
    const turn = within(screen.getByTestId('task-turn-tsk_run'));
    const toggle = within(await turn.findByTestId('think-fold')).getByRole('button');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(turn.queryByTestId('think-body')).toBeNull();
    expect(turn.getByTestId('rich-message')).toHaveTextContent('Updated');
    const push = (seq: number, type: 'content_delta' | 'status' | 'thought_delta', payload: Record<string, unknown>) =>
      stream.onTaskEvent?.({ taskId: 'tsk_run', event: { taskId: 'tsk_run', id: seq + 10, seq, type, payload, createdAt: '2026-12-13T08:00:12Z' } });
    act(() => {
      stream.onConnectionChange?.(false);
      push(6, 'content_delta', { text: ' second' });
      push(5, 'content_delta', { text: ' first' });
      push(6, 'content_delta', { text: ' second' });
    });
    expect(screen.getByText(/Reconnecting/)).toBeInTheDocument();
    await waitFor(() => expect(turn.getByTestId('rich-message')).toHaveTextContent(/first second$/));
    await user.click(toggle);
    const log = turn.getByTestId('think-body');
    expect(log).toHaveTextContent('Inspecting workspace');
    expect(log).toHaveTextContent('src/app.ts');
    expect(log).toHaveTextContent('Keep it concise');
    act(() => {
      stream.onConnectionChange?.(true);
      push(7, 'thought_delta', { text: 'Last step' });
      push(8, 'content_delta', { text: ' final' });
      push(9, 'status', { status: 'completed' });
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(log).toHaveTextContent('Last step');
    expect(turn.getByTestId('rich-message')).toHaveTextContent(/first second final$/);
    await user.click(toggle);
    expect(turn.queryByTestId('think-body')).toBeNull();
    expect(turn.getByTestId('rich-message')).toHaveTextContent(/first second final$/);
  });

  it('combines thought chunks in order, exposes expandable command/output details, and supports one-tap retry', async () => {
    const user = userEvent.setup();
    const { task } = await createMockApi().getTaskDetail('tsk_run');
    const first = task.events[0];
    const second = { ...first, id: 31, seq: 2, payload: { text: ' **Checking build**' } };
    const tool = { ...task.events[1], seq: 3 };
    const result = { ...tool, id: 32, seq: 4, type: 'tool_result' as const, payload: {
      name: 'read_file', result: { ok: false, error: 'file missing' }
    } };
    const cmdCall = {
      id: 33, taskId: 'tsk_run', seq: 5, type: 'tool_call' as const,
      payload: { name: 'run_command', args: { command: 'npm run build', cwd: 'repos/milo' } },
      createdAt: '2026-12-13T08:00:05Z'
    };
    const cmdResult = {
      id: 34, taskId: 'tsk_run', seq: 6, type: 'tool_result' as const,
      payload: { name: 'run_command', result: { ok: true, exitCode: 0, durationMs: 1200, stdout: 'built ok' } },
      createdAt: '2026-12-13T08:00:06Z'
    };
    const merged = mergeEvents([second, tool], [first, second, result, cmdCall, cmdResult]);
    const steps = summarizeEvents(merged).steps;
    expect(steps).toHaveLength(3);
    expect(steps[0].text).toContain('Checking build');
    expect(steps[1].state).toBe('failed');
    expect(steps[1].output).toBe('file missing');
    expect(steps[2].command).toBe('npm run build');
    expect(steps[2].output).toBe('built ok');

    const onRetry = vi.fn();
    render(
      <>
        <ThinkFoldView task={{ ...task, status: 'completed' }} events={merged} steps={steps} onOpenFile={() => {}} />
        <ErrorCard error="fetch failed (ECONNRESET)" onRetry={onRetry} />
      </>
    );
    await user.click(screen.getByRole('button', { name: /Activity/i }));
    const cmdToggle = screen.getByRole('button', { name: /run command/i });
    await user.click(cmdToggle);
    expect(screen.getByTestId('activity-detail-33')).toHaveTextContent('$ npm run build');
    expect(screen.getByTestId('activity-detail-33')).toHaveTextContent('built ok');
    await user.click(screen.getByRole('button', { name: /Retry now/i }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('exposes the model’s supported effort levels with readable range values', async () => {
    const change = vi.fn();
    const user = userEvent.setup();
    render(<EffortSlider value="high" onChange={change} efforts={['low','medium','high','max']} />);
    const slider = screen.getByRole('slider');
    expect(slider).toHaveAttribute('aria-valuetext', 'High');
    expect(slider).toHaveAttribute('max', '3');
    expect(screen.queryByRole('button', { name: 'Off' })).toBeNull();
    fireEvent.change(screen.getByRole('slider'), { target: { value: '3' } });
    expect(change).toHaveBeenCalledWith('max');
  });

  it.each([
    ['gemini-3.8-flash', 'gemini-4-neon'],
    ['codex:gpt-6.2-sol', 'codex:gpt-6.3-astra']
  ])('replaces saved %s within its provider and filters both pickers', async (oldId, nextId) => {
    localStorage.setItem('milo_model_v1', oldId);
    const user = userEvent.setup();
    const api = createMockApi();
    const ids = ['codex:gpt-5.6-luna', 'codex:gpt-6', 'codex:gpt-6.2-sol', 'gemini-3.8-flash', 'gemini-pro-latest',
      'codex:gpt-6.3-astra', 'codex:gpt-6.10-astra', 'codex:gpt-7', 'gemini-4-neon', 'gemini-5'];
    vi.mocked(api.getModels).mockResolvedValue({ stale: [], models: ids.map(id =>
      ({ id, label: id, efforts: ['auto'], defaultEffort: 'auto', isDefault: id === oldId })) });
    render(<App apiClient={api} />);
    await user.click(await screen.findByText('Workspace Audit'));
    await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
    for (const label of ['Model', 'Agent Model']) {
      const picker = screen.getByLabelText(label) as HTMLSelectElement;
      expect(picker.value).toBe(nextId);
      expect(Array.from(picker.options, option => option.value)).toEqual(ids.slice(5));
    }
  });

  it('requests feedback on opening the model selector, selecting a new model and changing effort', async () => {
    const user = userEvent.setup();
    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    try {
      render(<App apiClient={createMockApi()} />);
      await user.click(await screen.findByText('Workspace Audit'));
      const select = screen.getByLabelText('Model');
      vibrate.mockClear();
      await user.click(select);
      expect(vibrate.mock.calls).toEqual([[7]]);
      fireEvent.change(select, { target: { value: 'codex:gpt-6.3-astra' } });
      expect(vibrate.mock.calls).toEqual([[7], [7]]);
      await user.click(screen.getByTestId('effort-trigger-btn'));
      vibrate.mockClear();
      const slider = screen.getByRole('slider');
      for (const value of ['3', '4', '4', '3']) fireEvent.input(slider, { target: { value } });
      expect(vibrate.mock.calls).toEqual([[7], [7], [7]]);
    } finally {
      Reflect.deleteProperty(navigator, 'vibrate');
    }
  });

  it('remembers effort per model and applies a newly discovered level without a client update', async () => {
    const user = userEvent.setup();
    const api = createMockApi();
    render(<App apiClient={api} />);
    await user.click(await screen.findByText('Workspace Audit'));
    const select = screen.getByLabelText('Model');
    await user.selectOptions(select, 'codex:gpt-6.3-astra');
    await user.click(screen.getByTestId('effort-trigger-btn'));
    fireEvent.change(screen.getByRole('slider'), { target: { value: '6' } });
    await user.selectOptions(select, 'gemini-4-argon');
    await user.click(screen.getByTestId('effort-trigger-btn'));
    expect(screen.getByRole('slider')).toHaveAttribute('max', '2');
    expect(screen.queryByRole('button', { name: 'Persistent' })).toBeNull();
    await user.selectOptions(select, 'codex:gpt-6.3-astra');
    expect(screen.getByTestId('effort-trigger-btn')).toHaveTextContent('Persistent');
    vi.mocked(api.getModels).mockResolvedValueOnce({ stale: [], models: [
      { id: 'codex:gpt-6.10-new', label: 'Future model', efforts: ['auto'], defaultEffort: 'auto' }
    ] });
    await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
    await user.click(screen.getByRole('button', { name: 'Refresh models' }));
    await user.selectOptions(screen.getByLabelText('Agent Model'), 'codex:gpt-6.10-new');
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.getByTestId('effort-trigger-btn')).toHaveTextContent('Auto');
  });

  it('routes Codex requests, respects composition and keeps a failed draft for resubmission', async () => {
    const user = userEvent.setup();
    const api = createMockApi();
    vi.mocked(api.enqueueTask).mockRejectedValueOnce(new Error('Please reconnect'));
    render(<App apiClient={api} />);
    await user.click(await screen.findByText('Workspace Audit'));
    await user.selectOptions(screen.getByLabelText('Model'), 'codex:gpt-6.3-astra');
    const input = screen.getByLabelText('Message input');
    fireEvent.change(input, { target: { value: 'Review code' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(api.enqueueTask).not.toHaveBeenCalled();
    const send = screen.getByRole('button', { name: 'Send' });
    await user.click(send);
    expect(await screen.findByText('Please reconnect')).toBeInTheDocument();
    expect(input).toHaveValue('Review code');
    expect(api.enqueueTask).toHaveBeenCalledWith('Review code', 'codex:gpt-6.3-astra', undefined, 'ses_1', 'medium', undefined, false, expect.stringMatching(/^req_/));
    await user.click(send);
    expect(input).toHaveValue('');
    await user.click(screen.getByLabelText('Stop response'));
    expect(api.deleteOrCancelTask).toHaveBeenCalledWith('tsk_run', true);
  });

  it('supports mobile CodeEditorView editing, symbols, wrap, and saving', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <CodeEditorView
        path="src/demo.ts"
        language="typescript"
        initialContent="const a = 1;"
        theme="dark"
        onSave={onSave}
      />
    );

    await user.click(screen.getByRole('button', { name: '=>' }));
    await user.click(screen.getByRole('button', { name: /Toggle line wrap/i }));
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    await user.click(screen.getByRole('button', { name: /Save/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
  });

  it('renders ImageViewer, AudioPlayer, and VideoPlayer controls and events', async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const { container } = render(
      <>
        <ImageViewer src="/img.png" name="demo.png" />
        <AudioPlayer src="/audio.wav" name="tone.wav" />
        <VideoPlayer src="/video.mp4" name="clip.mp4" />
      </>
    );

    const img = container.querySelector('img')!;
    Object.defineProperty(img, 'naturalWidth', { value: 800 });
    Object.defineProperty(img, 'naturalHeight', { value: 600 });
    fireEvent.load(img);
    fireEvent.doubleClick(img);
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    await user.click(screen.getByRole('button', { name: 'Zoom out' }));

    const audio = container.querySelector('audio')!;
    Object.defineProperty(audio, 'duration', { value: 60 });
    fireEvent.loadedMetadata(audio);
    fireEvent.timeUpdate(audio);
    fireEvent.ended(audio);
    await user.click(screen.getByRole('button', { name: 'Play' }));
    await user.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    await user.click(screen.getByRole('button', { name: 'Rewind 10 seconds' }));
    await user.click(screen.getByRole('button', { name: '1x' }));
    fireEvent.change(screen.getByLabelText('Audio progress'), { target: { value: '5' } });

    const video = container.querySelector('video')!;
    Object.defineProperty(video, 'duration', { value: 30 });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);
    fireEvent.ended(video);
    fireEvent.click(video);
    await user.click(screen.getByRole('button', { name: 'Mute' }));
    fireEvent.change(screen.getByLabelText('Video progress'), { target: { value: '3' } });
  });

  it('runs project-grouped sessions, directory picker project creation, inline queue sheet, composer dropdowns, and file viewers', async () => {
    const user = userEvent.setup();
    const api = createMockApi();
    render(<App apiClient={api} />);

    // 1. Sessions home grouped by Project (no Queue bottom tab!)
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    expect(screen.getByTestId('project-group-prj_1')).toBeInTheDocument();
    expect(screen.getAllByRole('button').filter((b) => b.className.includes('nav-tab'))).toHaveLength(2);

    // 2. Create a new Project via Explorer Directory Picker -> create a Session in that project
    await user.click(screen.getByTestId('top-new-session-btn'));
    expect(screen.getByTestId('new-session-sheet')).toBeInTheDocument();
    await user.click(screen.getByTestId('add-project-inline-btn'));
    await user.click(screen.getByTestId('open-dir-picker-btn'));
    await waitFor(() => expect(screen.getByTestId('directory-picker')).toBeInTheDocument());

    await user.click(screen.getByTestId('picker-row-docs'));
    await user.click(screen.getByRole('button', { name: 'New folder' }));
    await user.type(screen.getByLabelText('New folder name'), 'specs');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.makeDirectory).toHaveBeenCalledWith('docs/specs'));

    await user.click(screen.getByTestId('confirm-directory-btn'));
    await user.type(screen.getByLabelText('Project Name'), ' Docs');
    await user.click(screen.getByTestId('create-project-btn'));
    await waitFor(() => expect(api.createProject).toHaveBeenCalled());

    await user.click(screen.getByTestId('select-project-prj_1'));
    await user.type(screen.getByLabelText('Session Title (Optional)'), 'Kickoff');
    await user.click(screen.getByTestId('start-session-btn'));
    await waitFor(() => expect(api.createSession).toHaveBeenCalled());

    // Return to Sessions home and open existing active session ses_1
    await user.click(screen.getByRole('button', { name: 'Back to sessions' }));
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    await user.click(screen.getByText('Workspace Audit'));
    await waitFor(() => expect(screen.getByTestId('task-turn-tsk_run')).toBeInTheDocument());

    // 3. Full-width composer + Model dropdown + Stepped Effort slider tray + Enqueue + Steer
    await user.selectOptions(screen.getByLabelText('Model'), 'gemini-4-argon');
    await user.click(screen.getByTestId('effort-trigger-btn'));
    await waitFor(() => expect(screen.getByTestId('effort-slider')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('slider'), { target: { value: '2' } });
    const input = screen.getByLabelText('Message input');
    await user.type(input, 'Build unit tests');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.enqueueTask).toHaveBeenCalledWith('Build unit tests', 'gemini-4-argon', undefined, 'ses_1', 'high', undefined, false, expect.stringMatching(/^req_/)));

    const steerToggle = screen.getAllByRole('button').find((b) => b.className.includes('composer-mode-btn'))!;
    await user.click(steerToggle);
    await user.type(input, 'Keep it brief{Enter}');
    await waitFor(() => expect(api.steerTask).toHaveBeenCalledWith('tsk_run', 'Keep it brief', expect.stringMatching(/^req_/)));

    // 4. Open Inline Queue Sheet (NO Queue tab!) -> reorder, steer, cancel, delete
    await user.click(screen.getByTestId('inline-queue-btn'));
    await waitFor(() => expect(screen.getByTestId('inline-queue-sheet')).toBeInTheDocument());

    const moveDownBtns = screen.getAllByRole('button', { name: 'Move down' });
    await user.click(moveDownBtns[0]);
    await waitFor(() => expect(api.reorderQueue).toHaveBeenCalled());

    const queueSheet = screen.getByTestId('inline-queue-sheet');
    const steerBtns = within(queueSheet).getAllByRole('button', { name: /^Steer$/i });
    await user.click(steerBtns[0]);
    await user.type(within(queueSheet).getByLabelText('Steer active task'), 'Monochrome only');
    await user.click(within(queueSheet).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.steerTask).toHaveBeenCalledWith('tsk_run', 'Monochrome only'));

    await user.click(screen.getByRole('button', { name: /Cancel/i }));
    await waitFor(() => expect(api.deleteOrCancelTask).toHaveBeenCalledWith('tsk_run', true));

    await user.click(screen.getByRole('button', { name: 'Close queue' }));

    // 5. Click LLM file link -> opens CodeEditorView -> save -> check Image/Audio/Video viewers
    await user.click(screen.getAllByTestId('llm-file-link')[0]);
    await waitFor(() => expect(screen.getByTestId('code-editor')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: ';' }));
    await user.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(api.saveTextFile).toHaveBeenCalled());

    await user.click(screen.getByRole('button', { name: 'Back to files' }));
    await user.click(screen.getByTestId('file-row-demo.png'));
    expect(screen.getByTestId('image-viewer')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to files' }));

    await user.click(screen.getByTestId('file-row-tone.wav'));
    expect(screen.getByTestId('audio-player')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to files' }));

    await user.click(screen.getByTestId('file-row-clip.mp4'));
    expect(screen.getByTestId('video-player')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back to files' }));

    // 6. Settings sheet Model dropdown + Stepped Effort slider + Lock/Unlock + Theme
    await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
    await user.selectOptions(screen.getByLabelText('Agent Model'), 'gemini-4-neon');
    fireEvent.change(within(screen.getByTestId('settings-sheet')).getByRole('slider'), { target: { value: '1' } });
    await user.click(screen.getByRole('button', { name: 'Light' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    await user.click(screen.getByRole('button', { name: 'Lock' }));
    await waitFor(() => expect(api.lockVault).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await waitFor(() => expect(api.unlockVault).toHaveBeenCalled());

    // 7. Toggle top theme + Explorer search & dir navigation + SessionsHomeView delete session & project + SSE handlers
    await user.click(screen.getByRole('button', { name: 'Toggle theme' }));
    await user.type(screen.getByLabelText('Search files'), 'demo');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    await user.click(screen.getByTestId('file-row-src'));
    await user.click(screen.getByRole('button', { name: 'Workspace' }));

    // Switch to Sessions tab -> go back to Sessions Home -> delete session & project
    const sessionsNav = screen.getAllByRole('button').find((b) => b.className.includes('nav-tab') && b.textContent?.includes('Sessions'))!;
    await user.click(sessionsNav);
    await user.click(screen.getByRole('button', { name: 'Back to sessions' }));
    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /New session in Backend/i }));
    await user.click(screen.getByTestId('add-project-inline-btn'));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: /Delete session Workspace Audit/i }));
    await waitFor(() => expect(api.deleteSession).toHaveBeenCalledWith('ses_1'));
    // Backend now has 0 sessions and moved to the bottom collapsed group; expand it to delete Backend
    await user.click(screen.getByTestId('toggle-empty-projects-btn'));
    await user.click(screen.getByRole('button', { name: /Delete project Backend/i }));
    await waitFor(() => expect(api.deleteProject).toHaveBeenCalledWith('prj_1'));
  });

  it('exercises SSE callbacks, empty projects state, RichMessage lists, and queued task actions', async () => {
    const user = userEvent.setup();
    const onTableFileOpen = vi.fn();
    render(
      <RichMessage
        content={
          '# Heading\n\n**Bold text** with ***both***, *italic*, ~~old~~, [docs](https://example.com), [icon](workspace://modicon.tex)\n\n- [x] Finished step\n- [ ] Next step\n\n- See [pic](workspace://a.png), [aud](workspace://b.mp3), [vid](workspace://c.mp4) and `inlineCode`\n\n1. First item\n2. Second item\n\n| Platform | Status | Cost |\n| :--- | :---: | ---: |\n| **Linux** | OK<br>Ready | `$18` |\n| macOS | [cfg](workspace://src/app.ts) | $0 |\n\n---\n\n> Quoted summary'
        }
        onOpenFile={onTableFileOpen}
      />
    );
    expect(screen.getByText('inlineCode')).toBeInTheDocument();
    expect(screen.getByText('Bold text')).toBeInTheDocument();
    expect(screen.getByText('both')).toBeInTheDocument();
    expect(screen.getByTestId('rich-task-list')).toBeInTheDocument();
    expect(screen.getByText('Finished step')).toBeInTheDocument();
    expect(screen.getByText('Next step')).toBeInTheDocument();
    expect(screen.getByText('First item')).toBeInTheDocument();
    const tableWrap = screen.getByTestId('rich-table');
    expect(within(tableWrap).getByRole('table')).toBeInTheDocument();
    expect(within(tableWrap).getByRole('columnheader', { name: 'Platform' })).toHaveStyle({ textAlign: 'left' });
    expect(within(tableWrap).getByRole('columnheader', { name: 'Status' })).toHaveStyle({ textAlign: 'center' });
    expect(within(tableWrap).getByRole('columnheader', { name: 'Cost' })).toHaveStyle({ textAlign: 'right' });
    expect(within(tableWrap).getByText('$18')).toBeInTheDocument();
    expect(tableWrap.querySelector('br')).not.toBeNull();
    await user.click(within(tableWrap).getByTestId('llm-file-link'));
    expect(onTableFileOpen).toHaveBeenCalledWith('src/app.ts');
    expect(screen.getByText('Quoted summary')).toBeInTheDocument();

    const { CodeEditorView } = await import('../src/components/CodeEditorView');
    render(
      <CodeEditorView
        path="repos/up/main.up"
        language="up"
        initialContent={'# comment\n/* block\ncomment */\nimport math from std\n@inline\nfunc main() => print(f"v={0x10} {true}")\n"""multi\nline"""\n'}
        theme="dark"
        onSave={async () => {}}
      />
    );
    render(
      <CodeEditorView
        path="repos/up/out.ll"
        language="llvm"
        initialContent={'; LLVM IR\ntarget triple = "x86_64"\n@str = private constant [4 x i8] c"hi\\00"\ndefine i32 @main() #0 {\n  %1 = add i32 1, 2\n  ret i32 %1\n}\n'}
        theme="dark"
        onSave={async () => {}}
      />
    );

    let sseHandlers: Parameters<DaemonApiClient['subscribeEvents']>[0] | null = null;
    const api = createMockApi();
    vi.spyOn(api, 'listSessions').mockResolvedValueOnce({ projects: [], sessions: [] });
    vi.spyOn(api, 'subscribeEvents').mockImplementation((h) => {
      sseHandlers = h;
      h.onConnectionChange?.(true);
      return () => {};
    });

    render(<App apiClient={api} />);
    await waitFor(() => expect(screen.getByTestId('sessions-empty')).toBeInTheDocument());
    await user.click(screen.getByTestId('empty-new-session-btn'));
    expect(screen.getByTestId('new-session-sheet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));

    // Push live SSE updates
    const sesData = await api.listSessions();
    const qData = await api.listQueue();
    sseHandlers!.onSnapshot?.({ projects: sesData.projects, sessions: sesData.sessions, tasks: qData.tasks, vault: qData.vault, activeTaskId: qData.activeTaskId });
    sseHandlers!.onSessionsUpdated?.({ projects: sesData.projects, sessions: sesData.sessions });
    sseHandlers!.onQueueUpdated?.({ tasks: qData.tasks });
    sseHandlers!.onVaultStatus?.({ unlocked: false, unlockedBy: null, unlockedAt: null, authorizedClients: 2 });
    sseHandlers!.onTaskEvent?.({
      taskId: 'tsk_run',
      event: { id: 99, taskId: 'tsk_run', seq: 99, type: 'thought_delta', payload: { text: ' More.' }, createdAt: '2026-12-13T08:01:00Z' }
    });

    await waitFor(() => expect(screen.getByTestId('sessions-home')).toBeInTheDocument());
    await user.click(screen.getByText('Workspace Audit'));
    await waitFor(() => expect(screen.getByTestId('inline-queue-btn')).toBeInTheDocument());

    // Exercise reading older events, then returning to the live edge.
    const mainEl = document.querySelector('main.main-viewport') as HTMLElement;
    Object.defineProperty(mainEl, 'scrollHeight', { value: 1600, configurable: true });
    Object.defineProperty(mainEl, 'clientHeight', { value: 600, configurable: true });
    mainEl.scrollTop = 900;
    fireEvent.touchStart(mainEl);
    mainEl.scrollTop = 600;
    fireEvent.scroll(mainEl);
    const fab = screen.queryByTestId('scroll-compose-fab');
    if (fab) await user.click(fab);
    const inputEl = screen.getByLabelText('Message input');
    fireEvent.focus(inputEl);
    fireEvent.blur(inputEl);

    await user.click(screen.getByTestId('inline-queue-btn'));
    const sheet = screen.getByTestId('inline-queue-sheet');
    const steerQueuedBtns = within(sheet).getAllByRole('button', { name: /^Steer$/i });
    await user.click(steerQueuedBtns[1]);
    await user.type(within(sheet).getByLabelText('Attach steering note'), 'Skip mocks');
    await user.click(within(sheet).getByRole('button', { name: 'Apply' }));
    const moveUp = within(sheet).getAllByRole('button', { name: 'Move up' });
    await user.click(moveUp[1]);
    const delBtn = within(sheet).getAllByRole('button', { name: 'Delete task' });
    await user.click(delBtn[0]);
    const openBtn = within(sheet).getByRole('button', { name: /Open/i });
    await user.click(openBtn);
  });
});
