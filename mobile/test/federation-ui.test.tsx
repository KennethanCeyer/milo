import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  deriveFederationSummary,
  formatExecutionHostLabel,
  hostOsIcon,
  hostOsLabel,
  resolveExecutionHost
} from '../src/utils/executionHost.up';
import { ExecutionHostBadge } from '../src/components/ExecutionHostBadge.upx';
import { FederationSummaryBar } from '../src/components/FederationSummaryBar.upx';
import { QueuePanel } from '../src/components/QueuePanel.upx';
import { InlineQueueSheet } from '../src/components/InlineQueueSheet.upx';
import { SessionsHomeView } from '../src/components/SessionsHomeView.upx';
import { TaskTurn } from '../src/components/TaskTurn.upx';
import { App } from '../src/App.upx';
import type {
  DaemonApiClient,
  FederationSummary,
  SessionRecord,
  TaskRecord
} from '../src/api/client.up';

const SAMPLE_FEDERATION: FederationSummary = {
  localHost: { hostName: 'Cloud VM', hostOs: 'cloud', peerId: 'cloud-vm' },
  connectedPeers: 2,
  activeFederatedTasks: 1,
  queuedFederatedTasks: 1,
  activeLocalTasks: 0,
  queuedLocalTasks: 1,
  nodes: [
    {
      peerId: 'cloud-vm',
      hostName: 'Cloud VM',
      hostOs: 'cloud',
      executionTarget: 'local',
      status: 'online',
      activeTasks: 0,
      queuedTasks: 1,
      lastSeenAt: '2026-12-16T12:00:00.000Z',
      isLocal: true
    },
    {
      peerId: 'mac-studio',
      hostName: 'Mac Studio',
      hostOs: 'macos',
      executionTarget: 'federated',
      status: 'online',
      activeTasks: 1,
      queuedTasks: 0,
      lastSeenAt: '2026-12-16T12:00:00.000Z',
      isLocal: false
    },
    {
      peerId: 'win-pc',
      hostName: 'Windows PC',
      hostOs: 'windows',
      executionTarget: 'federated',
      status: 'online',
      activeTasks: 0,
      queuedTasks: 1,
      lastSeenAt: '2026-12-16T12:00:00.000Z',
      isLocal: false
    },
    {
      peerId: 'linux-gpu',
      hostName: 'Linux GPU',
      hostOs: 'linux',
      executionTarget: 'federated',
      status: 'offline',
      activeTasks: 0,
      queuedTasks: 0,
      lastSeenAt: '2026-12-16T08:00:00.000Z',
      isLocal: false
    }
  ]
};

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'tsk_1',
    sessionId: 'ses_1',
    prompt: 'Build and sign iOS client',
    status: 'running',
    position: 1,
    model: 'codex:gpt-6.3-astra',
    thinkingBudget: 4096,
    clientCn: 'iphone',
    createdAt: '2026-12-16T12:00:00.000Z',
    startedAt: '2026-12-16T12:00:01.000Z',
    completedAt: null,
    error: null,
    ...overrides
  };
}

describe('Execution host utilities & OS icon mapping', () => {
  it('resolves local defaults and federated host metadata across all 4 OS types', () => {
    const def = resolveExecutionHost(undefined);
    expect(def).toEqual({
      executionTarget: 'local',
      hostName: 'Cloud VM',
      hostOs: 'cloud',
      peerId: null,
      isFederated: false
    });
    expect(formatExecutionHostLabel(def, false)).toBe('Local · Cloud VM');
    expect(formatExecutionHostLabel(def, true)).toBe('Cloud VM');

    const mac = resolveExecutionHost({ peerId: 'mac-studio', hostName: 'Mac Studio' });
    expect(mac.executionTarget).toBe('federated');
    expect(mac.hostOs).toBe('macos');
    expect(formatExecutionHostLabel(mac, false)).toBe('Federated · Mac Studio');
    expect(formatExecutionHostLabel(mac, true)).toBe('Mac Studio');

    const win = resolveExecutionHost({ executionTarget: 'federated', hostName: 'Windows PC' });
    expect(win.hostOs).toBe('windows');

    const lin = resolveExecutionHost({ executionTarget: 'federated', hostName: 'Ubuntu Rig' });
    expect(lin.hostOs).toBe('linux');

    const unknownFed = resolveExecutionHost({ executionTarget: 'federated', hostName: 'Custom Rig' });
    expect(unknownFed.hostOs).toBe('linux');

    expect(hostOsIcon('windows')).toBe('ri-windows-fill');
    expect(hostOsIcon('macos')).toBe('ri-apple-fill');
    expect(hostOsIcon('linux')).toBe('ri-ubuntu-line');
    expect(hostOsIcon('cloud')).toBe('ri-cloud-line');

    expect(hostOsLabel('windows')).toBe('Windows');
    expect(hostOsLabel('macos')).toBe('macOS');
    expect(hostOsLabel('linux')).toBe('Linux');
    expect(hostOsLabel('cloud')).toBe('Cloud');
  });

  it('derives federation summary from federated tasks when server summary is absent', () => {
    expect(deriveFederationSummary(null, [])).toBeNull();
    expect(deriveFederationSummary(null, [makeTask({ executionTarget: 'local', hostName: 'Cloud VM', hostOs: 'cloud' })])).toBeNull();

    const derived = deriveFederationSummary(null, [
      makeTask({ id: 't1', status: 'running', executionTarget: 'federated', hostName: 'Mac Studio', hostOs: 'macos', peerId: 'mac-studio' }),
      makeTask({ id: 't2', status: 'queued', executionTarget: 'federated', hostName: 'Mac Studio', hostOs: 'macos', peerId: 'mac-studio' }),
      makeTask({ id: 't3', status: 'queued', executionTarget: 'federated', hostName: 'Windows PC', hostOs: 'windows', peerId: 'win-pc' }),
      makeTask({ id: 't4', status: 'running', executionTarget: 'local', hostName: 'Cloud VM', hostOs: 'cloud' }),
      makeTask({ id: 't5', status: 'queued', executionTarget: 'local', hostName: 'Cloud VM', hostOs: 'cloud' })
    ]);
    expect(derived).not.toBeNull();
    expect(derived?.activeFederatedTasks).toBe(1);
    expect(derived?.queuedFederatedTasks).toBe(2);
    expect(derived?.activeLocalTasks).toBe(1);
    expect(derived?.queuedLocalTasks).toBe(1);
    expect(derived?.nodes.length).toBe(3);
  });
});

describe('ExecutionHostBadge & FederationSummaryBar components', () => {
  it('renders OS icons and federated vs local styles cleanly', () => {
    const { container } = render(
      <div>
        <ExecutionHostBadge executionTarget="federated" hostName="Mac Studio" hostOs="macos" peerId="mac-studio" emphasis="inverted" testId="b-mac" />
        <ExecutionHostBadge executionTarget="federated" hostName="Windows PC" hostOs="windows" peerId="win-pc" compact testId="b-win" />
        <ExecutionHostBadge executionTarget="federated" hostName="Ubuntu Node" hostOs="linux" peerId="linux-1" testId="b-lin" />
        <ExecutionHostBadge executionTarget="local" hostName="Cloud VM" hostOs="cloud" testId="b-cloud" />
      </div>
    );

    expect(screen.getByTestId('b-mac')).toHaveTextContent('Federated ·Mac Studio');
    expect(screen.getByTestId('b-mac').querySelector('.ri-apple-fill')).toBeTruthy();
    expect(screen.getByTestId('b-mac').className).toContain('is-inverted');

    expect(screen.getByTestId('b-win').querySelector('.ri-windows-fill')).toBeTruthy();
    expect(screen.getByTestId('b-win').querySelector('.ri-share-forward-line')).toBeTruthy();

    expect(screen.getByTestId('b-lin').querySelector('.ri-ubuntu-line')).toBeTruthy();
    expect(screen.getByTestId('b-cloud').querySelector('.ri-cloud-line')).toBeTruthy();
    expect(container.textContent).toContain('Local ·Cloud VM');
  });

  it('renders FederationSummaryBar with online count, delegated load, and per-node OS icons', () => {
    render(<FederationSummaryBar federation={SAMPLE_FEDERATION} />);
    expect(screen.getByTestId('federation-summary-bar')).toBeInTheDocument();
    expect(screen.getByTestId('federation-online-count')).toHaveTextContent('3/4 online');
    expect(screen.getByTestId('federation-delegated-count')).toHaveTextContent('1 active · 1 queued');
    expect(screen.getByTestId('federation-node-mac-studio').querySelector('.ri-apple-fill')).toBeTruthy();
    expect(screen.getByTestId('federation-node-win-pc').querySelector('.ri-windows-fill')).toBeTruthy();
    expect(screen.getByTestId('federation-node-linux-gpu').querySelector('.ri-ubuntu-line')).toBeTruthy();
    expect(screen.getByTestId('federation-node-cloud-vm').querySelector('.ri-cloud-line')).toBeTruthy();
  });

  it('shows Execution Host label when only local Cloud VM node exists', () => {
    render(
      <FederationSummaryBar
        federation={{
          localHost: { hostName: 'Cloud VM', hostOs: 'cloud', peerId: 'cloud-vm' },
          connectedPeers: 0,
          activeFederatedTasks: 0,
          queuedFederatedTasks: 0,
          activeLocalTasks: 0,
          queuedLocalTasks: 0,
          nodes: [
            {
              peerId: 'cloud-vm',
              hostName: 'Cloud VM',
              hostOs: 'cloud',
              executionTarget: 'local',
              status: 'online',
              activeTasks: 0,
              queuedTasks: 0,
              lastSeenAt: '2026-12-16T12:00:00.000Z',
              isLocal: true
            }
          ]
        }}
      />
    );
    expect(screen.getByText('Execution Host')).toBeInTheDocument();
    expect(screen.queryByTestId('federation-delegated-count')).not.toBeInTheDocument();
  });
});

describe('Federation visibility in QueuePanel, SessionsHomeView, TaskTurn, and App', () => {
  it('renders execution host badges and summary bar in QueuePanel & InlineQueueSheet', () => {
    const tasks: TaskRecord[] = [
      makeTask({
        id: 'tsk_run',
        status: 'running',
        prompt: 'Patch iOS bundle',
        executionTarget: 'federated',
        hostName: 'Mac Studio',
        hostOs: 'macos',
        peerId: 'mac-studio'
      }),
      makeTask({
        id: 'tsk_q1',
        status: 'queued',
        position: 1,
        prompt: 'Run Windows E2E',
        executionTarget: 'federated',
        hostName: 'Windows PC',
        hostOs: 'windows',
        peerId: 'win-pc'
      }),
      makeTask({
        id: 'tsk_done',
        status: 'completed',
        position: 2,
        prompt: 'Lint server',
        executionTarget: 'local',
        hostName: 'Cloud VM',
        hostOs: 'cloud'
      })
    ];

    render(
      <InlineQueueSheet
        open={true}
        tasks={tasks}
        federation={SAMPLE_FEDERATION}
        onReorder={vi.fn(async () => {})}
        onSteer={vi.fn(async () => {})}
        onDeleteOrCancel={vi.fn(async () => {})}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId('federation-summary-bar')).toBeInTheDocument();
    expect(screen.getByTestId('queue-host-tsk_run')).toHaveAttribute('data-host-os', 'macos');
    expect(screen.getByTestId('queue-host-tsk_run')).toHaveAttribute('data-execution-target', 'federated');
    expect(screen.getByTestId('queue-host-tsk_q1')).toHaveAttribute('data-host-os', 'windows');
    expect(screen.getByTestId('queue-host-tsk_done')).toHaveAttribute('data-host-os', 'cloud');
    expect(screen.getByTestId('queue-host-tsk_done')).toHaveAttribute('data-execution-target', 'local');
  });

  it('renders federation summary bar and per-session execution host badges in SessionsHomeView', () => {
    const sessions: SessionRecord[] = [
      {
        id: 'ses_mac',
        projectId: 'prj_1',
        projectName: 'milo',
        projectDirectory: 'repos/milo',
        title: 'iOS Release Build',
        createdAt: '2026-12-16T12:00:00Z',
        updatedAt: '2026-12-16T12:05:00Z',
        taskCount: 2,
        runningCount: 1,
        queuedCount: 0,
        executionTarget: 'federated',
        hostName: 'Mac Studio',
        hostOs: 'macos',
        peerId: 'mac-studio',
        federatedActiveCount: 1
      },
      {
        id: 'ses_local',
        projectId: null,
        projectName: 'General',
        projectDirectory: '',
        title: 'Quick cloud audit',
        createdAt: '2026-12-16T11:00:00Z',
        updatedAt: '2026-12-16T11:05:00Z',
        taskCount: 1,
        runningCount: 0,
        queuedCount: 0,
        executionTarget: 'local',
        hostName: 'Cloud VM',
        hostOs: 'cloud',
        peerId: null
      }
    ];

    render(
      <SessionsHomeView
        projects={[{ id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-16T10:00:00Z' }]}
        sessions={sessions}
        federation={SAMPLE_FEDERATION}
        onOpenSession={vi.fn()}
        onNewSession={vi.fn()}
        onDeleteSession={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
      />
    );

    expect(screen.getByTestId('federation-summary-bar')).toBeInTheDocument();
    expect(screen.getByTestId('session-host-ses_mac')).toHaveAttribute('data-host-os', 'macos');
    expect(screen.getByTestId('session-host-ses_mac')).toHaveAttribute('data-execution-target', 'federated');
    expect(screen.getByTestId('session-host-ses_local')).toHaveAttribute('data-host-os', 'cloud');
    expect(screen.getByTestId('session-host-ses_local')).toHaveAttribute('data-execution-target', 'local');
  });

  it('renders execution host badge and neutral provider label in TaskTurn', () => {
    const task = makeTask({
      id: 'tsk_turn_win',
      model: 'claude:claude-sonnet-4-5',
      executionTarget: 'federated',
      hostName: 'Windows PC',
      hostOs: 'windows',
      peerId: 'win-pc'
    });
    render(
      <TaskTurn
        task={task}
        events={[]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onToast={vi.fn()}
        sending={false}
      />
    );
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    const badge = screen.getByTestId('turn-host-tsk_turn_win');
    expect(badge).toHaveAttribute('data-host-os', 'windows');
    expect(badge).toHaveTextContent('Federated ·Windows PC');
  });

  it('shows federated host badge in live session header and inline queue banner in App and updates on SSE', async () => {
    let fedHandler: ((data: { federation: FederationSummary }) => void) | undefined;
    const mockApi = {
      getUnlockKey: () => 'unlock',
      getBaseUrl: () => '',
      getStatus: vi.fn(async () => ({
        status: 'ok',
        startedAt: '2026-12-16T10:00:00Z',
        client: { cn: 'iphone', fingerprint: 'fp' },
        vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-16T10:00:00Z', authorizedClients: 1, codexConfigured: true },
        federation: SAMPLE_FEDERATION,
        activeTaskId: 'tsk_run'
      })),
      getModels: vi.fn(async () => ({
        models: [{ id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['high'], defaultEffort: 'high' }],
        stale: []
      })),
      listSessions: vi.fn(async () => ({
        projects: [{ id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-16T10:00:00Z' }],
        sessions: [
          {
            id: 'ses_fed',
            projectId: 'prj_1',
            projectName: 'milo',
            projectDirectory: 'repos/milo',
            title: 'Mac Signing Pipeline',
            createdAt: '2026-12-16T12:00:00Z',
            updatedAt: '2026-12-16T12:05:00Z',
            taskCount: 1,
            runningCount: 1,
            queuedCount: 0,
            executionTarget: 'federated',
            hostName: 'Mac Studio',
            hostOs: 'macos',
            peerId: 'mac-studio'
          }
        ]
      })),
      listQueue: vi.fn(async () => ({
        tasks: [
          makeTask({
            id: 'tsk_run',
            sessionId: 'ses_fed',
            status: 'running',
            executionTarget: 'federated',
            hostName: 'Mac Studio',
            hostOs: 'macos',
            peerId: 'mac-studio'
          })
        ],
        federation: SAMPLE_FEDERATION,
        activeTaskId: 'tsk_run',
        vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-12-16T10:00:00Z', authorizedClients: 1 }
      })),
      getTaskDetail: vi.fn(async () => ({
        task: {
          ...makeTask({
            id: 'tsk_run',
            sessionId: 'ses_fed',
            status: 'running',
            executionTarget: 'federated',
            hostName: 'Mac Studio',
            hostOs: 'macos',
            peerId: 'mac-studio'
          }),
          events: [],
          steerings: []
        }
      })),
      listHostActions: vi.fn(async () => ({ actions: [], pendingCount: 0 })),
      listJobWatches: vi.fn(async () => ({ watches: [], activeCount: 0 })),
      subscribeEvents: vi.fn((handlers: { onFederationUpdated?: (data: { federation: FederationSummary }) => void }) => {
        fedHandler = handlers.onFederationUpdated;
        return () => {};
      })
    } as unknown as DaemonApiClient;

    render(<App apiClient={mockApi} />);
    await waitFor(() => expect(screen.getByTestId('federation-summary-bar')).toBeInTheDocument());
    expect(screen.getByTestId('session-host-ses_fed')).toHaveAttribute('data-host-os', 'macos');

    // Trigger SSE federation_updated
    fedHandler?.({
      federation: {
        ...SAMPLE_FEDERATION,
        activeFederatedTasks: 2,
        queuedFederatedTasks: 0
      }
    });
    await waitFor(() => expect(screen.getByTestId('federation-delegated-count')).toHaveTextContent('2 active'));

    // Open session and verify live header badge + inline queue banner host badge
    await userEvent.click(screen.getByText('Mac Signing Pipeline'));
    await waitFor(() => expect(screen.getByTestId('session-header-host-badge')).toBeInTheDocument());
    expect(screen.getByTestId('session-header-host-badge')).toHaveAttribute('data-host-os', 'macos');
    expect(screen.getByTestId('session-header-host-badge')).toHaveAttribute('data-execution-target', 'federated');
    expect(screen.getByTestId('queue-banner-host-badge')).toHaveAttribute('data-host-os', 'macos');
  });
});

describe('Mobile badge/pill anti-wrapping and flat design CSS regression guard', () => {
  it('enforces white-space: nowrap and flex-shrink: 0 on all badges, pills, and chips without drop shadows', () => {
    const cssDir = path.resolve(__dirname, '../src/design-system');
    const css = fs
      .readdirSync(cssDir)
      .filter((f) => f.endsWith('.css'))
      .sort()
      .map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8'))
      .join('\n');

    const requiredNoWrapSelectors = [
      '.status-tag',
      '.action-pill',
      '.exec-host-badge',
      '.federation-metric-chip',
      '.federation-node-pill',
      '.wu-status-badge'
    ];

    for (const sel of requiredNoWrapSelectors) {
      const idx = css.indexOf(sel);
      expect(idx, `Selector ${sel} must exist in app.css`).toBeGreaterThan(-1);
      const blockEnd = css.indexOf('}', idx);
      const block = css.slice(idx, blockEnd + 1);
      expect(block, `Selector ${sel} must enforce white-space: nowrap`).toMatch(/white-space\s*:\s*nowrap/);
      expect(block, `Selector ${sel} must enforce flex-shrink: 0`).toMatch(/flex-shrink\s*:\s*0/);
    }

    // Design-style guard: zero shadows or emojis in app.css
    expect(css).not.toMatch(/(?:box-shadow|text-shadow)\s*:\s*(?!none\b|initial\b|unset\b|0\b)/i);
    expect(css).not.toMatch(/drop-shadow\s*\(/i);
    expect(css).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
