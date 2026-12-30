import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiClient, type ProjectRecord, type SessionRecord, type TaskRecord } from '../src/api/client';
import { App } from '../src/App';
import { ErrorCard } from '../src/components/ErrorCard';
import { QueuePanel } from '../src/components/QueuePanel';
import { SessionComposerDock } from '../src/components/SessionComposerDock';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import { SettingsSheet } from '../src/components/SettingsSheet';
import { modelRequiresVault } from '../src/utils/formatError';

function mkTask(
  id: string,
  prompt: string,
  status: TaskRecord['status'],
  position: number,
  model = 'codex:gpt-6.3-astra',
  sessionId = 'ses_1'
): TaskRecord {
  return {
    id,
    sessionId,
    prompt,
    status,
    position,
    model,
    thinkingBudget: 4096,
    clientCn: 'iphone',
    createdAt: '2026-12-26T10:00:00Z',
    startedAt: status === 'running' ? '2026-12-26T10:00:01Z' : null,
    completedAt: null,
    error: null
  };
}

describe('RAM Vault locked visibility across QueuePanel, SessionComposerDock, SessionsHomeView, and App', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('distinguishes vault-independent AGY models from vault-backed models', () => {
    expect(modelRequiresVault('agy')).toBe(false);
    expect(modelRequiresVault('agy:gemini-4-neon')).toBe(false);
    expect(modelRequiresVault('gemini-4-neon')).toBe(true);
    expect(modelRequiresVault('codex:gpt-6.3-astra')).toBe(true);
    expect(modelRequiresVault('claude:claude-sonnet-4-6')).toBe(true);
    expect(modelRequiresVault('opencode:anthropic/claude-sonnet-4-5')).toBe(true);
    expect(modelRequiresVault('aider:claude-sonnet-4-5')).toBe(true);
  });

  it('shows monochrome vault-locked banner and per-task lock badges in QueuePanel and triggers unlock callback', () => {
    const onUnlockVault = vi.fn();
    const tasks = [
      mkTask('q1', 'Codex build task', 'queued', 1, 'codex:gpt-6.3-astra'),
      mkTask('q2', 'AGY check task', 'queued', 2, 'agy:gemini-4-neon')
    ];

    const { rerender } = render(
      <QueuePanel
        tasks={tasks}
        vaultUnlocked={false}
        onUnlockVault={onUnlockVault}
        onReorder={vi.fn().mockResolvedValue(undefined)}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );

    const banner = screen.getByTestId('queue-vault-locked-banner');
    expect(banner).toHaveTextContent('RAM Vault locked');
    expect(banner).toHaveTextContent('1 queued task waiting for unlock');
    expect(screen.getByTestId('queue-vault-tag-q1')).toHaveTextContent('Locked');
    expect(screen.queryByTestId('queue-vault-tag-q2')).toBeNull();

    fireEvent.click(screen.getByTestId('queue-vault-unlock-btn'));
    expect(onUnlockVault).toHaveBeenCalledTimes(1);

    // AGY-only queued tasks still show informational locked banner with unlock button
    rerender(
      <QueuePanel
        tasks={[mkTask('q2', 'AGY check task', 'queued', 1, 'agy:gemini-4-neon')]}
        vaultUnlocked={false}
        onUnlockVault={onUnlockVault}
        onReorder={vi.fn().mockResolvedValue(undefined)}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    expect(screen.getByTestId('queue-vault-locked-banner')).toHaveTextContent('AGY tasks run without vault');

    // Unlocked vault hides banner and per-task lock tag
    rerender(
      <QueuePanel
        tasks={tasks}
        vaultUnlocked={true}
        onUnlockVault={onUnlockVault}
        onReorder={vi.fn().mockResolvedValue(undefined)}
        onSteer={vi.fn().mockResolvedValue(undefined)}
        onDeleteOrCancel={vi.fn().mockResolvedValue(undefined)}
        onInspectTask={vi.fn()}
      />
    );
    expect(screen.queryByTestId('queue-vault-locked-banner')).toBeNull();
    expect(screen.queryByTestId('queue-vault-tag-q1')).toBeNull();
  });

  it('shows vault-locked banner in SessionComposerDock and SessionsHomeView only for vault-blocked queued tasks', () => {
    const onUnlock = vi.fn();
    const activeSession: SessionRecord = {
      id: 'ses_1',
      projectId: 'prj_1',
      projectName: 'Demo',
      projectDirectory: 'repos/demo',
      title: 'Demo Session',
      taskCount: 2,
      runningCount: 0,
      queuedCount: 2,
      createdAt: '2026-12-26T10:00:00Z',
      updatedAt: '2026-12-26T10:00:00Z'
    };
    const blockedTasks = [
      mkTask('q1', 'Task A', 'queued', 1, 'gemini-4-neon'),
      mkTask('q2', 'Task B', 'queued', 2, 'codex:gpt-6.3-astra')
    ];

    const { rerender } = render(
      <SessionComposerDock
        activeSession={activeSession}
        activeTask={null}
        queued={blockedTasks}
        pendingTotal={2}
        showJump={false}
        connected={true}
        sessionOutbox={[]}
        steerMode={false}
        stopping={false}
        sending={false}
        modelUnavailable={false}
        modelsLoading={false}
        sendError={null}
        files={[]}
        composerText=""
        effortTrayOpen={false}
        effort="high"
        efforts={['low', 'high']}
        model="agy:gemini-4-neon"
        models={[{ id: 'agy:gemini-4-neon', label: 'Gemini Neon', provider: 'agy', efforts: ['low', 'high'], defaultEffort: 'high' }]}
        codexConfigured={true}
        vaultUnlocked={false}
        onUnlockVault={onUnlock}
        pickerRef={{ current: null }}
        inputRef={{ current: null }}
        onJumpToLatest={vi.fn()}
        onFlushOutbox={vi.fn()}
        onDiscardOutboxFirst={vi.fn()}
        onOpenQueueSheet={vi.fn()}
        onToggleSteerMode={vi.fn()}
        onStopTask={vi.fn()}
        onUpdateFiles={vi.fn()}
        onComposerChange={vi.fn()}
        onComposerFocus={vi.fn()}
        onChangeModel={vi.fn()}
        onChangeEffort={vi.fn()}
        onToggleEffortTray={vi.fn()}
        onCloseEffortTray={vi.fn()}
        onSubmit={vi.fn()}
        onBranch={vi.fn()}
      />
    );

    const dockBanner = screen.getByTestId('session-vault-locked-banner');
    expect(dockBanner).toHaveTextContent('2 queued tasks waiting for unlock');
    fireEvent.click(screen.getByTestId('session-vault-unlock-btn'));
    expect(onUnlock).toHaveBeenCalledTimes(1);

    // Only AGY queued tasks and AGY model selected -> no blocked banner in composer dock
    rerender(
      <SessionComposerDock
        activeSession={activeSession}
        activeTask={null}
        queued={[mkTask('q3', 'AGY Task', 'queued', 1, 'agy:gemini-4-neon')]}
        pendingTotal={1}
        showJump={false}
        connected={true}
        sessionOutbox={[]}
        steerMode={false}
        stopping={false}
        sending={false}
        modelUnavailable={false}
        modelsLoading={false}
        sendError={null}
        files={[]}
        composerText=""
        effortTrayOpen={false}
        effort="high"
        efforts={['low', 'high']}
        model="agy:gemini-4-neon"
        models={[{ id: 'agy:gemini-4-neon', label: 'Gemini Neon', provider: 'agy', efforts: ['low', 'high'], defaultEffort: 'high' }]}
        codexConfigured={true}
        vaultUnlocked={false}
        onUnlockVault={onUnlock}
        pickerRef={{ current: null }}
        inputRef={{ current: null }}
        onJumpToLatest={vi.fn()}
        onFlushOutbox={vi.fn()}
        onDiscardOutboxFirst={vi.fn()}
        onOpenQueueSheet={vi.fn()}
        onToggleSteerMode={vi.fn()}
        onStopTask={vi.fn()}
        onUpdateFiles={vi.fn()}
        onComposerChange={vi.fn()}
        onComposerFocus={vi.fn()}
        onChangeModel={vi.fn()}
        onChangeEffort={vi.fn()}
        onToggleEffortTray={vi.fn()}
        onCloseEffortTray={vi.fn()}
        onSubmit={vi.fn()}
        onBranch={vi.fn()}
      />
    );
    expect(screen.queryByTestId('session-vault-locked-banner')).toBeNull();

    // Selecting a vault-backed model with 0 queued tasks still warns before sending
    rerender(
      <SessionComposerDock
        activeSession={activeSession}
        activeTask={null}
        queued={[]}
        pendingTotal={0}
        showJump={false}
        connected={true}
        sessionOutbox={[]}
        steerMode={false}
        stopping={false}
        sending={false}
        modelUnavailable={false}
        modelsLoading={false}
        sendError={null}
        files={[]}
        composerText=""
        effortTrayOpen={false}
        effort="high"
        efforts={['low', 'high']}
        model="codex:gpt-6.3-astra"
        models={[
          { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'high'], defaultEffort: 'high' },
          { id: 'agy:gemini-4-neon', label: 'Gemini Neon', provider: 'agy', efforts: ['low', 'high'], defaultEffort: 'high' }
        ]}
        codexConfigured={true}
        vaultUnlocked={false}
        onUnlockVault={onUnlock}
        pickerRef={{ current: null }}
        inputRef={{ current: null }}
        onJumpToLatest={vi.fn()}
        onFlushOutbox={vi.fn()}
        onDiscardOutboxFirst={vi.fn()}
        onOpenQueueSheet={vi.fn()}
        onToggleSteerMode={vi.fn()}
        onStopTask={vi.fn()}
        onUpdateFiles={vi.fn()}
        onComposerChange={vi.fn()}
        onComposerFocus={vi.fn()}
        onChangeModel={vi.fn()}
        onChangeEffort={vi.fn()}
        onToggleEffortTray={vi.fn()}
        onCloseEffortTray={vi.fn()}
        onSubmit={vi.fn()}
        onBranch={vi.fn()}
      />
    );
    const modelBanner = screen.getByTestId('session-vault-locked-banner');
    expect(modelBanner).toHaveTextContent('RAM Vault locked');
    expect(modelBanner).toHaveTextContent('requires RAM Vault unlock');
    expect(modelBanner).toHaveTextContent('agy:*');
    fireEvent.click(screen.getByTestId('session-vault-unlock-btn'));
    expect(onUnlock).toHaveBeenCalledTimes(2);

    // Both queued vault-blocked tasks and a vault-backed model selected
    rerender(
      <SessionComposerDock
        activeSession={activeSession}
        activeTask={null}
        queued={blockedTasks}
        pendingTotal={2}
        showJump={false}
        connected={true}
        sessionOutbox={[]}
        steerMode={false}
        stopping={false}
        sending={false}
        modelUnavailable={false}
        modelsLoading={false}
        sendError={null}
        files={[]}
        composerText=""
        effortTrayOpen={false}
        effort="high"
        efforts={['low', 'high']}
        model="codex:gpt-6.3-astra"
        models={[{ id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'high'], defaultEffort: 'high' }]}
        codexConfigured={true}
        vaultUnlocked={false}
        onUnlockVault={onUnlock}
        pickerRef={{ current: null }}
        inputRef={{ current: null }}
        onJumpToLatest={vi.fn()}
        onFlushOutbox={vi.fn()}
        onDiscardOutboxFirst={vi.fn()}
        onOpenQueueSheet={vi.fn()}
        onToggleSteerMode={vi.fn()}
        onStopTask={vi.fn()}
        onUpdateFiles={vi.fn()}
        onComposerChange={vi.fn()}
        onComposerFocus={vi.fn()}
        onChangeModel={vi.fn()}
        onChangeEffort={vi.fn()}
        onToggleEffortTray={vi.fn()}
        onCloseEffortTray={vi.fn()}
        onSubmit={vi.fn()}
        onBranch={vi.fn()}
      />
    );
    expect(screen.getByTestId('session-vault-locked-banner')).toHaveTextContent('2 queued tasks waiting for unlock');
    expect(screen.getByTestId('session-vault-locked-banner')).toHaveTextContent('also requires unlock or switch to agy:*');

    // SessionsHomeView shows banner when vault is locked and blocked tasks exist
    const projects: ProjectRecord[] = [{ id: 'prj_1', name: 'Demo', directory: 'repos/demo', createdAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:00Z' }];
    render(
      <SessionsHomeView
        projects={projects}
        sessions={[activeSession]}
        tasks={blockedTasks}
        vaultUnlocked={false}
        onUnlockVault={onUnlock}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onDeleteSession={vi.fn().mockResolvedValue(undefined)}
        onDeleteProject={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.getByTestId('home-vault-locked-banner')).toHaveTextContent('2 queued tasks waiting for unlock');
    fireEvent.click(screen.getByTestId('home-vault-unlock-btn'));
    expect(onUnlock).toHaveBeenCalledTimes(3);
  });

  it('opens VaultUnlockModal when hasPassphrase is true and SettingsSheet when hasPassphrase is false from App', async () => {
    const makeClient = (hasPassphrase: boolean) => {
      const api = new DaemonApiClient('http://127.0.0.1:9999');
      vi.spyOn(api, 'getStatus').mockResolvedValue({
        status: 'ok',
        startedAt: '2026-12-26T10:00:00Z',
        client: { cn: 'iphone', fingerprint: 'a'.repeat(64), principalType: 'passkey' },
        vault: {
          unlocked: false,
          unlockedBy: null,
          unlockedAt: null,
          authorizedClients: 1,
          hasPassphrase,
          codexConfigured: true,
          geminiConfigured: true
        },
        activeTaskId: null,
        queueCount: 1
      });
      vi.spyOn(api, 'getAuthSession').mockResolvedValue({
        authenticated: true,
        passkeyEnabled: true,
        enrolled: true,
        vault: { unlocked: false, hasPassphrase }
      });
      vi.spyOn(api, 'listSessions').mockResolvedValue({
        projects: [{ id: 'prj_1', name: 'Demo', directory: 'repos/demo', createdAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:00Z' }],
        sessions: [{
          id: 'ses_1',
          projectId: 'prj_1',
          projectName: 'Demo',
          projectDirectory: 'repos/demo',
          title: 'Queued Session',
          taskCount: 1,
          runningCount: 0,
          queuedCount: 1,
          createdAt: '2026-12-26T10:00:00Z',
          updatedAt: '2026-12-26T10:00:00Z'
        }]
      });
      vi.spyOn(api, 'listQueue').mockResolvedValue({
        tasks: [mkTask('q_locked', 'Waiting codex task', 'queued', 1, 'codex:gpt-6.3-astra', 'ses_1')],
        activeTaskId: null
      });
      vi.spyOn(api, 'getModels').mockResolvedValue({
        models: [{ id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['high'], defaultEffort: 'high', isDefault: true }],
        stale: []
      });
      vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
      vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
      vi.spyOn(api, 'listToolApprovals').mockResolvedValue({ approvals: [] });
      vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});
      return api;
    };

    const { unmount } = render(<App apiClient={makeClient(true)} />);
    const unlockBtn = await screen.findByTestId('home-vault-unlock-btn');
    fireEvent.click(unlockBtn);
    await waitFor(() => expect(screen.getByTestId('vault-unlock-modal')).toBeInTheDocument());
    unmount();

    render(<App apiClient={makeClient(false)} />);
    const unlockBtnNoPass = await screen.findByTestId('home-vault-unlock-btn');
    fireEvent.click(unlockBtnNoPass);
    await waitFor(() => expect(screen.getByTestId('settings-sheet')).toBeInTheDocument());
  });

  it('syncs SettingsSheet draftKey when unlockKey prop updates and shows browser storage status + Client Certificate CN guidance', () => {
    const api = {
      pushInfo: vi.fn().mockResolvedValue({ supported: false, enabled: false }),
      setPush: vi.fn(),
      listPasskeys: vi.fn().mockResolvedValue({ credentials: [] }),
      listDeviceTokens: vi.fn().mockResolvedValue({ tokens: [] }),
      listToolPolicies: vi.fn().mockResolvedValue({ policies: [] })
    } as unknown as DaemonApiClient;
    const selection = {
      model: 'codex:gpt-6.3-astra',
      models: [{ id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['high'], defaultEffort: 'high' }],
      efforts: ['high'],
      effort: 'high',
      loading: false,
      stale: [],
      select: vi.fn(),
      changeEffort: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined)
    } as unknown as Parameters<typeof SettingsSheet>[0]['selection'];
    const baseStatus = {
      status: 'ok' as const,
      startedAt: '2026-12-26T10:00:00Z',
      client: { cn: 'macbook-pro', fingerprint: 'b'.repeat(64), principalType: 'mtls' as const },
      vault: {
        unlocked: false,
        unlockedBy: null,
        unlockedAt: null,
        authorizedClients: 1,
        hasPassphrase: false,
        codexConfigured: true,
        geminiConfigured: true
      },
      activeTaskId: null,
      queueCount: 0
    };

    const { rerender } = render(
      <SettingsSheet
        open={true}
        onClose={vi.fn()}
        status={baseStatus}
        unlockKey=""
        api={api}
        liveSearch={false}
        onLiveSearch={vi.fn()}
        selection={selection}
        themePref="system"
        onSaveUnlockKey={vi.fn().mockResolvedValue(undefined)}
        onLockVault={vi.fn().mockResolvedValue(undefined)}
        onChangeModel={vi.fn()}
        onChangeTheme={vi.fn()}
      />
    );

    const input = screen.getByLabelText('Certificate Unlock Key') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(screen.getByTestId('unlock-key-storage-badge')).toHaveTextContent('Not saved in browser');
    expect(screen.getByTestId('unlock-key-hint')).toHaveTextContent('Client Certificate CN "macbook-pro"');

    // Prop update synchronizes draftKey and updates storage badge
    rerender(
      <SettingsSheet
        open={true}
        onClose={vi.fn()}
        status={baseStatus}
        unlockKey="synced-browser-unlock-key"
        api={api}
        liveSearch={false}
        onLiveSearch={vi.fn()}
        selection={selection}
        themePref="system"
        onSaveUnlockKey={vi.fn().mockResolvedValue(undefined)}
        onLockVault={vi.fn().mockResolvedValue(undefined)}
        onChangeModel={vi.fn()}
        onChangeTheme={vi.fn()}
      />
    );

    expect((screen.getByLabelText('Certificate Unlock Key') as HTMLInputElement).value).toBe('synced-browser-unlock-key');
    expect(screen.getByTestId('unlock-key-storage-badge')).toHaveTextContent('Saved in browser');
  });

  it('shows pre-send composer vault-locked banner inside App session view when queue is empty and opens unlock sheet', async () => {
    const api = new DaemonApiClient({ baseUrl: 'http://127.0.0.1:9999', unlockKey: '' });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-26T10:00:00Z',
      client: { cn: 'iphone', fingerprint: 'c'.repeat(64), principalType: 'mtls' },
      vault: {
        unlocked: false,
        unlockedBy: null,
        unlockedAt: null,
        authorizedClients: 1,
        hasPassphrase: false,
        codexConfigured: true,
        geminiConfigured: true
      },
      activeTaskId: null,
      queueCount: 0
    });
    vi.spyOn(api, 'getAuthSession').mockResolvedValue({
      authenticated: true,
      passkeyEnabled: false,
      enrolled: true,
      vault: { unlocked: false, hasPassphrase: false }
    });
    vi.spyOn(api, 'listSessions').mockResolvedValue({
      projects: [{ id: 'prj_1', name: 'Demo', directory: 'repos/demo', createdAt: '2026-12-26T10:00:00Z', updatedAt: '2026-12-26T10:00:00Z' }],
      sessions: [{
        id: 'ses_empty',
        projectId: 'prj_1',
        projectName: 'Demo',
        projectDirectory: 'repos/demo',
        title: 'Fresh Session',
        taskCount: 0,
        runningCount: 0,
        queuedCount: 0,
        createdAt: '2026-12-26T10:00:00Z',
        updatedAt: '2026-12-26T10:00:00Z'
      }]
    });
    vi.spyOn(api, 'listQueue').mockResolvedValue({ tasks: [], activeTaskId: null });
    vi.spyOn(api, 'getModels').mockResolvedValue({
      models: [
        { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'codex', efforts: ['high'], defaultEffort: 'high', isDefault: true },
        { id: 'agy:gemini-4-neon', label: 'Gemini Neon', provider: 'agy', efforts: ['high'], defaultEffort: 'high' }
      ],
      stale: []
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'listToolApprovals').mockResolvedValue({ approvals: [] });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    window.history.replaceState(null, '', '/sessions/ses_empty');
    render(<App apiClient={api} />);

    const banner = await screen.findByTestId('session-vault-locked-banner');
    expect(banner).toHaveTextContent('RAM Vault locked');
    expect(banner).toHaveTextContent('requires RAM Vault unlock');

    fireEvent.click(screen.getByTestId('session-vault-unlock-btn'));
    await waitFor(() => expect(screen.getByTestId('settings-sheet')).toBeInTheDocument());
    expect(screen.getByTestId('unlock-key-storage-badge')).toHaveTextContent('Not saved in browser');
    expect(screen.getByTestId('unlock-key-hint')).toHaveTextContent('Client Certificate CN "iphone"');

    window.history.replaceState(null, '', '/');
  });

  it('renders Server RAM Vault lock guidance in ErrorCard without conflating it with mTLS certificate errors', () => {
    const { rerender } = render(
      <ErrorCard error="Vault locked: unlock key or passphrase required to decrypt API key" />
    );
    const vaultCard = screen.getByTestId('error-card');
    expect(vaultCard).toHaveTextContent('Server RAM Vault is locked');
    expect(vaultCard).toHaveTextContent('Settings');
    expect(vaultCard).toHaveTextContent('agy:*');
    expect(vaultCard).not.toHaveTextContent('Authorized client certificate required');

    rerender(<ErrorCard error="Authorized client certificate required" />);
    const certCard = screen.getByTestId('error-card');
    expect(certCard).toHaveTextContent('Authorized client certificate required');
    expect(certCard).not.toHaveTextContent('Server RAM Vault is locked');
  });
});
