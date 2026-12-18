import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import { SettingsSheet } from '../src/components/SettingsSheet';
import type {
  DaemonApiClient,
  DaemonStatusResponse,
  InterSessionSettings,
  ProjectRecord,
  SessionRecord,
  TaskRecord
} from '../src/api/client';

function makeMockApi(opts?: { running?: boolean }) {
  const project: ProjectRecord = {
    id: 'prj_1',
    name: 'Milo',
    directory: 'repos/milo',
    createdAt: '2026-01-01T00:00:00Z'
  };
  let sessions: SessionRecord[] = [
    {
      id: 'ses_parent',
      projectId: 'prj_1',
      projectName: 'Milo',
      projectDirectory: 'repos/milo',
      title: 'Main Work',
      parentSessionId: null,
      parentSessionTitle: null,
      branchedFromTaskId: null,
      branchedAt: null,
      branchCount: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:01:00Z',
      taskCount: opts?.running ? 1 : 0,
      runningCount: opts?.running ? 1 : 0,
      queuedCount: 0
    }
  ];
  let tasks: TaskRecord[] = opts?.running
    ? [
        {
          id: 'tsk_running',
          sessionId: 'ses_parent',
          prompt: 'Long running task',
          status: 'running',
          position: 1,
          model: 'gemini-4-neon',
          thinkingBudget: 4096,
          clientCn: 'dev',
          createdAt: '2026-01-01T00:01:00Z',
          startedAt: '2026-01-01T00:01:00Z',
          completedAt: null,
          error: null
        }
      ]
    : [];

  let branchSeq = 0;

  const api = {
    getUnlockKey: vi.fn(() => 'unlock-key'),
    setUnlockKey: vi.fn(),
    pushInfo: vi.fn(async () => ({ publicKey: '', subscribed: false })),
    getModels: vi.fn(async () => ({
      defaultModel: 'gemini-4-neon',
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          provider: 'gemini',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high'
        }
      ],
      stale: [],
      providers: [{ id: 'gemini', name: 'Gemini', icon: 'ri-sparkling-line', available: true, statusDetail: 'Ready' }]
    })),
    getStatus: vi.fn(async (): Promise<DaemonStatusResponse> => ({
      status: 'ok',
      startedAt: '2026-01-01T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'a'.repeat(64) },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: '2026-01-01T00:00:00Z', authorizedClients: 1, codexConfigured: false },
      providers: [{ id: 'gemini', name: 'Gemini', icon: 'ri-sparkling-line', available: true, statusDetail: 'Ready' }],
      interSession: {
        enabled: true,
        allowEnqueueIfIdle: true,
        maxPayloadChars: 600,
        maxHops: 2,
        maxPerMinutePerSource: 6,
        maxPerMinuteGlobal: 20,
        pairCooldownMs: 15_000,
        maxPendingPerTargetTask: 3
      },
      activeTaskId: opts?.running ? 'tsk_running' : null,
      activeTaskIds: opts?.running ? ['tsk_running'] : []
    })),
    listSessions: vi.fn(async () => ({ projects: [project], sessions })),
    listQueue: vi.fn(async () => ({ tasks, activeTaskId: opts?.running ? 'tsk_running' : null, vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: null, authorizedClients: 1 } })),
    listHostActions: vi.fn(async () => ({ actions: [], pendingCount: 0 })),
    getTaskDetail: vi.fn(async (id: string) => ({
      task: { ...tasks.find((t) => t.id === id)!, events: [], steerings: [] }
    })),
    subscribeEvents: vi.fn(() => () => {}),
    enqueueTask: vi.fn(async (prompt: string, model?: string, _tb?: number, sessionId?: string) => {
      const task: TaskRecord = {
        id: `tsk_${Date.now()}`,
        sessionId: sessionId ?? 'ses_parent',
        prompt,
        status: 'queued',
        position: 2,
        model: model ?? 'gemini-4-neon',
        thinkingBudget: 4096,
        clientCn: 'dev',
        createdAt: new Date().toISOString(),
        startedAt: null,
        completedAt: null,
        error: null
      };
      tasks = [task, ...tasks];
      return { task };
    }),
    steerTask: vi.fn(async (taskId: string, message: string) => ({
      steering: { id: 'str_1', taskId, content: message, applied: false, createdAt: new Date().toISOString(), appliedAt: null }
    })),
    branchSession: vi.fn(async (parentId: string, input?: { prompt?: string; attachments?: Array<{ name: string; data: string }> }) => {
      branchSeq += 1;
      const newSes: SessionRecord = {
        id: `ses_branch_${branchSeq}`,
        projectId: 'prj_1',
        projectName: 'Milo',
        projectDirectory: 'repos/milo',
        title: input?.prompt ? input.prompt.slice(0, 40) : `Branch ${branchSeq}`,
        parentSessionId: parentId,
        parentSessionTitle: 'Main Work',
        branchedFromTaskId: 'tsk_running',
        branchedAt: new Date().toISOString(),
        branchCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        taskCount: input?.prompt ? 1 : 0,
        runningCount: 0,
        queuedCount: input?.prompt ? 1 : 0
      };
      sessions = [newSes, ...sessions];
      const task: TaskRecord | null = input?.prompt
        ? {
            id: `tsk_branch_${branchSeq}`,
            sessionId: newSes.id,
            prompt: input.prompt,
            status: 'queued',
            position: 1,
            model: 'gemini-4-neon',
            thinkingBudget: 4096,
            clientCn: 'dev',
            createdAt: new Date().toISOString(),
            startedAt: null,
            completedAt: null,
            error: null
          }
        : null;
      if (task) tasks = [task, ...tasks];
      return { session: newSes, task };
    }),
    deleteSession: vi.fn(async () => ({ deleted: 'ses_1' })),
    deleteProject: vi.fn(async () => ({ deleted: 'prj_1' }))
  };

  return api as unknown as DaemonApiClient & {
    steerTask: ReturnType<typeof vi.fn>;
    enqueueTask: ReturnType<typeof vi.fn>;
    branchSession: ReturnType<typeof vi.fn>;
  };
}

describe('Composer shortcuts (Enter / Ctrl+Enter / Cmd+Enter / Alt+Enter) and session branching UI', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('sends live Steer directly on Ctrl+Enter and Cmd+Enter when a task is running without toggling Steer mode', async () => {
    const api = makeMockApi({ running: true });
    render(<App apiClient={api} />);

    // Open session
    const row = await screen.findByTestId('session-row-ses_parent');
    fireEvent.click(row.querySelector('.session-row-main')!);

    const textarea = await screen.findByLabelText('Message input');

    // Ctrl+Enter while running -> direct steer without toggling Steer button
    fireEvent.change(textarea, { target: { value: 'Pivot to TypeScript tests' } });
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

    await waitFor(() => {
      expect(api.steerTask).toHaveBeenCalledWith('tsk_running', 'Pivot to TypeScript tests', expect.any(String));
    });
    expect(api.enqueueTask).not.toHaveBeenCalled();

    // Cmd+Enter (macOS metaKey) while running -> direct steer without toggling Steer button
    fireEvent.change(textarea, { target: { value: 'Also include edge cases' } });
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      expect(api.steerTask).toHaveBeenCalledWith('tsk_running', 'Also include edge cases', expect.any(String));
    });

    // Plain Enter while running -> enqueues next task normally
    fireEvent.change(textarea, { target: { value: 'Follow-up queued task' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    await waitFor(() => {
      expect(api.enqueueTask).toHaveBeenCalledWith(
        'Follow-up queued task',
        'gemini-4-neon',
        undefined,
        'ses_parent',
        'high',
        undefined,
        false,
        expect.any(String)
      );
    });
  });

  it('branches session via Alt+Enter and Branch button, navigates parent/child lineage, and shows branch metadata in home view', async () => {
    const api = makeMockApi({ running: true });
    render(<App apiClient={api} />);

    const row = await screen.findByTestId('session-row-ses_parent');
    fireEvent.click(row.querySelector('.session-row-main')!);

    const textarea = await screen.findByLabelText('Message input');

    // Alt+Enter with draft -> branches session with prompt and switches into child branch
    fireEvent.change(textarea, { target: { value: 'Try alternative algorithm' } });
    fireEvent.keyDown(textarea, { key: 'Enter', altKey: true });

    await waitFor(() => {
      expect(api.branchSession).toHaveBeenCalledWith(
        'ses_parent',
        expect.objectContaining({ prompt: 'Try alternative algorithm', model: 'gemini-4-neon' })
      );
    });

    // Lineage banner appears in the new branched session with clickable jump back to parent
    const jumpParentBtn = await screen.findByTestId('jump-parent-session-btn');
    expect(jumpParentBtn.textContent).toContain('Branched from Main Work');

    // Jump back to parent session -> parent now displays clickable child branch chip
    fireEvent.click(jumpParentBtn);
    const jumpChildBtn = await screen.findByTestId('jump-branch-btn-ses_branch_1');
    expect(jumpChildBtn.textContent).toContain('Try alternative algorithm');

    // Click composer Branch button with empty draft -> creates empty branch cleanly
    const branchBtn = screen.getByTestId('composer-branch-btn');
    fireEvent.click(branchBtn);

    await waitFor(() => {
      expect(api.branchSession).toHaveBeenCalledWith('ses_parent', {});
    });
  });

  it('renders branch icon, parent origin, and branch count in SessionsHomeView', () => {
    const projects: ProjectRecord[] = [
      { id: 'prj_1', name: 'Milo', directory: 'repos/milo', createdAt: '2026-01-01T00:00:00Z' }
    ];
    const sessions: SessionRecord[] = [
      {
        id: 'ses_parent',
        projectId: 'prj_1',
        projectName: 'Milo',
        projectDirectory: 'repos/milo',
        title: 'Root Thread',
        branchCount: 2,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:02:00Z',
        taskCount: 3,
        runningCount: 0,
        queuedCount: 0
      },
      {
        id: 'ses_child',
        projectId: 'prj_1',
        projectName: 'Milo',
        projectDirectory: 'repos/milo',
        title: 'Forked Idea',
        parentSessionId: 'ses_parent',
        parentSessionTitle: 'Root Thread',
        branchCount: 0,
        createdAt: '2026-01-01T00:01:00Z',
        updatedAt: '2026-01-01T00:01:30Z',
        taskCount: 1,
        runningCount: 0,
        queuedCount: 0
      }
    ];

    render(
      <SessionsHomeView
        projects={projects}
        sessions={sessions}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onDeleteSession={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
      />
    );

    expect(screen.getByTestId('session-row-ses_parent').textContent).toContain('2 branches');
    expect(screen.getByTestId('session-row-ses_child').textContent).toContain('from Root Thread');
  });

  it('toggles cross-session agent messaging settings in SettingsSheet', async () => {
    let current: InterSessionSettings = {
      enabled: true,
      allowEnqueueIfIdle: true,
      maxPayloadChars: 600,
      maxHops: 2,
      maxPerMinutePerSource: 6,
      maxPerMinuteGlobal: 20,
      pairCooldownMs: 15_000,
      maxPendingPerTargetTask: 3
    };
    const api = {
      pushInfo: vi.fn(async () => ({ publicKey: '', subscribed: false })),
      updateInterSessionSettings: vi.fn(async (patch: Partial<InterSessionSettings>) => {
        current = { ...current, ...patch };
        return { interSession: current };
      })
    } as unknown as DaemonApiClient;

    const status: DaemonStatusResponse = {
      status: 'ok',
      startedAt: '2026-01-01T00:00:00Z',
      client: { cn: 'dev', fingerprint: 'a'.repeat(64) },
      vault: { unlocked: true, unlockedBy: 'dev', unlockedAt: null, authorizedClients: 1 },
      interSession: current,
      activeTaskId: null
    };
    const onInterSessionChange = vi.fn();
    const onToast = vi.fn();

    render(
      <SettingsSheet
        open={true}
        onClose={vi.fn()}
        status={status}
        unlockKey=""
        api={api}
        liveSearch={false}
        onLiveSearch={vi.fn()}
        selection={{
          model: 'gemini-4-neon',
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['high'], defaultEffort: 'high' }],
          current: { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['high'], defaultEffort: 'high' },
          efforts: ['high'],
          effort: 'high',
          loading: false,
          stale: [],
          select: vi.fn(),
          changeEffort: vi.fn(),
          refresh: vi.fn(async () => {}),
          reuse: vi.fn()
        } as unknown as Parameters<typeof SettingsSheet>[0]['selection']}
        themePref="dark"
        onSaveUnlockKey={vi.fn(async () => {})}
        onLockVault={vi.fn(async () => {})}
        onChangeModel={vi.fn()}
        onChangeTheme={vi.fn()}
        onInterSessionChange={onInterSessionChange}
        onToast={onToast}
      />
    );

    fireEvent.click(screen.getByTestId('inter-session-idle-toggle'));
    await waitFor(() => {
      expect(api.updateInterSessionSettings).toHaveBeenCalledWith({ allowEnqueueIfIdle: false });
      expect(onToast).toHaveBeenCalledWith('Steer-only cross-session mode');
    });

    fireEvent.click(screen.getByTestId('inter-session-enabled-toggle'));
    await waitFor(() => {
      expect(api.updateInterSessionSettings).toHaveBeenCalledWith({ enabled: false });
      expect(onToast).toHaveBeenCalledWith('Cross-session injection disabled');
    });
  });
});
