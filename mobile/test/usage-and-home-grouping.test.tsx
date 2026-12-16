import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionsHomeView } from '../src/components/SessionsHomeView';
import { UsageSheet, buildPieSlices, formatTokenCompact, formatUsd } from '../src/components/UsageSheet';
import { App } from '../src/App';
import type {
  DaemonApiClient,
  ProjectRecord,
  SessionRecord,
  UsageBreakdownItem,
  UsageSummaryResponse
} from '../src/api/client';

function makeProject(id: string, name: string, dir: string): ProjectRecord {
  return { id, name, directory: dir, createdAt: '2026-05-01T00:00:00.000Z' };
}

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'ses_1',
    projectId: 'prj_1',
    projectName: 'Alpha',
    projectDirectory: 'repos/alpha',
    title: 'Active Session',
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T00:00:00.000Z',
    taskCount: 2,
    runningCount: 0,
    queuedCount: 0,
    ...overrides
  };
}

function makeUsageSummary(overrides: Partial<UsageSummaryResponse> = {}): UsageSummaryResponse {
  return {
    range: '30d',
    source: 'all',
    apiKeyConfigured: true,
    codexConfigured: true,
    billingNote: 'Aggregated directly from live API response usage metadata.',
    totals: {
      requests: 12,
      inputTokens: 1_200_000,
      outputTokens: 300_000,
      thoughtTokens: 100_000,
      cachedTokens: 250_000,
      totalTokens: 1_600_000,
      estimatedCostUsd: 7.45,
      apiKeyCostUsd: 6.2,
      apiKeyTokens: 1_200_000,
      oauthTokens: 400_000
    },
    byModel: [
      {
        key: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        subtitle: 'API Key metered',
        provider: 'gemini',
        authSource: 'api_key',
        requests: 8,
        inputTokens: 900_000,
        outputTokens: 200_000,
        thoughtTokens: 100_000,
        cachedTokens: 200_000,
        totalTokens: 1_200_000,
        estimatedCostUsd: 6.2,
        apiKeyCostUsd: 6.2,
        tokenSharePct: 75,
        costSharePct: 83.2,
        pricingPer1M: { inputPer1M: 2.0, outputPer1M: 12.0, cachedInputPer1M: 0.5, tier: 'Gemini Frontier / Pro' },
        lastUsedAt: '2026-05-10T10:00:00.000Z'
      },
      {
        key: 'codex:gpt-5.3-codex',
        label: 'Gpt 5.3 Codex',
        subtitle: 'OAuth / Subscription',
        provider: 'codex',
        authSource: 'oauth',
        requests: 4,
        inputTokens: 300_000,
        outputTokens: 100_000,
        thoughtTokens: 0,
        cachedTokens: 50_000,
        totalTokens: 400_000,
        estimatedCostUsd: 1.25,
        apiKeyCostUsd: 0,
        tokenSharePct: 25,
        costSharePct: 16.8,
        lastUsedAt: '2026-05-10T09:00:00.000Z'
      }
    ],
    byProject: [
      {
        key: 'prj_milo',
        label: 'milo',
        subtitle: 'Project workspace',
        projectId: 'prj_milo',
        projectName: 'milo',
        requests: 9,
        inputTokens: 1_000_000,
        outputTokens: 250_000,
        thoughtTokens: 100_000,
        cachedTokens: 200_000,
        totalTokens: 1_350_000,
        estimatedCostUsd: 6.4,
        apiKeyCostUsd: 5.5,
        tokenSharePct: 84.4,
        costSharePct: 85.9,
        lastUsedAt: '2026-05-10T10:00:00.000Z'
      },
      {
        key: '__general__',
        label: 'General',
        subtitle: 'No project · Workspace root',
        projectId: null,
        projectName: 'General',
        requests: 3,
        inputTokens: 200_000,
        outputTokens: 50_000,
        thoughtTokens: 0,
        cachedTokens: 50_000,
        totalTokens: 250_000,
        estimatedCostUsd: 1.05,
        apiKeyCostUsd: 0.7,
        tokenSharePct: 15.6,
        costSharePct: 14.1,
        lastUsedAt: '2026-05-10T08:00:00.000Z'
      }
    ],
    bySession: [
      {
        key: 'ses_ui',
        label: 'UI Analytics',
        subtitle: 'milo',
        projectId: 'prj_milo',
        projectName: 'milo',
        sessionId: 'ses_ui',
        requests: 12,
        inputTokens: 1_200_000,
        outputTokens: 300_000,
        thoughtTokens: 100_000,
        cachedTokens: 250_000,
        totalTokens: 1_600_000,
        estimatedCostUsd: 7.45,
        apiKeyCostUsd: 6.2,
        tokenSharePct: 100,
        costSharePct: 100,
        lastUsedAt: '2026-05-10T10:00:00.000Z'
      }
    ],
    recent: [],
    ...overrides
  };
}

describe('SessionsHomeView active-first ordering & bottom collapsed empty projects group', () => {
  it('shows projects with sessions first sorted by recency and collapses empty projects at the bottom by default', async () => {
    const user = userEvent.setup();
    const onNew = vi.fn();
    const onDeleteProject = vi.fn().mockResolvedValue(undefined);
    const projects = [
      makeProject('prj_empty_1', 'Empty One', 'repos/empty-1'),
      makeProject('prj_older', 'Older Active', 'repos/older'),
      makeProject('prj_empty_2', 'Empty Two', 'repos/empty-2'),
      makeProject('prj_newest', 'Newest Active', 'repos/newest')
    ];
    const sessions = [
      makeSession({ id: 'ses_old', projectId: 'prj_older', title: 'Old Chat', updatedAt: '2026-05-01T10:00:00.000Z' }),
      makeSession({ id: 'ses_new', projectId: 'prj_newest', title: 'Latest Chat', updatedAt: '2026-05-02T10:00:00.000Z' })
    ];

    const { container } = render(
      <SessionsHomeView
        projects={projects}
        sessions={sessions}
        onOpenSession={vi.fn()}
        onNewSession={onNew}
        onDeleteSession={vi.fn().mockResolvedValue(undefined)}
        onDeleteProject={onDeleteProject}
      />
    );

    // Order in DOM: General -> Newest Active -> Older Active -> empty-projects-group (collapsed)
    const sections = Array.from(container.querySelectorAll('section.project-group')).map((el) =>
      el.getAttribute('data-testid')
    );
    expect(sections).toEqual([
      'general-sessions-group',
      'project-group-prj_newest',
      'project-group-prj_older',
      'empty-projects-group'
    ]);

    // Empty projects group is collapsed by default
    const toggleBtn = screen.getByTestId('toggle-empty-projects-btn');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('empty-projects-list')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-group-prj_empty_1')).not.toBeInTheDocument();

    // Expand empty projects group
    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('empty-projects-list')).toBeInTheDocument();
    expect(screen.getByTestId('project-group-prj_empty_1')).toBeInTheDocument();
    expect(screen.getByTestId('project-group-prj_empty_2')).toBeInTheDocument();

    // Click row or + button on an empty project starts a session in that project
    await user.click(screen.getByLabelText('New session in Empty One'));
    expect(onNew).toHaveBeenCalledWith('prj_empty_1');
    await user.click(screen.getByText('Empty Two'));
    expect(onNew).toHaveBeenCalledWith('prj_empty_2');
    await user.click(screen.getByLabelText('Delete project Empty Two'));
    expect(onDeleteProject).toHaveBeenCalledWith('prj_empty_2');

    // Collapse again
    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('empty-projects-list')).not.toBeInTheDocument();
  });
});

describe('UsageSheet analytics helpers and interactive UI', () => {
  it('formats token counts, USD amounts, and pie slices including Other aggregation', () => {
    expect(formatTokenCompact(0)).toBe('0');
    expect(formatTokenCompact(-5)).toBe('0');
    expect(formatTokenCompact(420)).toBe('420');
    expect(formatTokenCompact(12500)).toBe('12.5k');
    expect(formatTokenCompact(2_450_000)).toBe('2.45M');

    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.0042)).toBe('$0.0042');
    expect(formatUsd(3.5)).toBe('$3.50');

    expect(buildPieSlices([], 'tokens')).toEqual([]);

    const manyItems: UsageBreakdownItem[] = Array.from({ length: 8 }, (_, idx) => ({
      key: `m_${idx}`,
      label: `Model ${idx}`,
      requests: 1,
      inputTokens: 1000,
      outputTokens: 500,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 1500,
      estimatedCostUsd: 0.01,
      apiKeyCostUsd: 0.01,
      tokenSharePct: 12.5,
      costSharePct: 12.5,
      lastUsedAt: '2026-05-10T00:00:00.000Z'
    }));
    const slices = buildPieSlices(manyItems, 'tokens');
    expect(slices).toHaveLength(6);
    expect(slices[5].key).toBe('__other__');
    expect(slices[5].label).toBe('Other (3)');
  });

  it('renders totals, pie chart, filters, and collapsible individual breakdown rows', async () => {
    const user = userEvent.setup();
    const api = {
      getUsage: vi.fn().mockResolvedValue(makeUsageSummary())
    } as unknown as DaemonApiClient;

    render(<UsageSheet open={true} onClose={vi.fn()} api={api} />);

    await waitFor(() => expect(screen.getByTestId('usage-pie-chart')).toBeInTheDocument());
    expect(screen.getByTestId('usage-total-tokens')).toHaveTextContent('1.60M');
    expect(screen.getByTestId('usage-total-cost')).toHaveTextContent('$7.45');
    expect(screen.getByTestId('pie-slice-gemini-4-neon')).toBeInTheDocument();

    // Individual rows are collapsed by default
    expect(screen.queryByTestId('usage-item-detail-gemini-4-neon')).not.toBeInTheDocument();

    // Expand one row individually
    await user.click(screen.getByTestId('usage-item-toggle-gemini-4-neon'));
    expect(screen.getByTestId('usage-item-detail-gemini-4-neon')).toBeInTheDocument();
    expect(screen.getByTestId('usage-item-detail-gemini-4-neon')).toHaveTextContent('$2/12'.replace('$2/12', '$2/$12 per 1M'));

    // Expand all -> both rows open -> Collapse all -> none open
    await user.click(screen.getByTestId('usage-toggle-all-btn'));
    expect(screen.getByTestId('usage-item-detail-codex:gpt-5.3-codex')).toBeInTheDocument();
    await user.click(screen.getByTestId('usage-toggle-all-btn'));
    expect(screen.queryByTestId('usage-item-detail-gemini-4-neon')).not.toBeInTheDocument();

    // Clicking pie legend toggles that breakdown item
    await user.click(screen.getByText('Gemini 4 Neon', { selector: '.usage-legend-label' }));
    expect(screen.getByTestId('usage-item-detail-gemini-4-neon')).toBeInTheDocument();

    // Switch metric to Cost and dimension to Project & Session
    await user.click(screen.getByRole('button', { name: 'Cost' }));
    await user.click(screen.getByRole('button', { name: 'Project' }));
    expect(screen.getByTestId('usage-item-prj_milo')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Session' }));
    expect(screen.getByTestId('usage-item-ses_ui')).toBeInTheDocument();

    // Switch time range and source filter + refresh
    await user.click(screen.getByRole('button', { name: '7d' }));
    await user.click(screen.getByTestId('usage-source-api_key'));
    await user.click(screen.getByTestId('usage-refresh-btn'));
    await waitFor(() => expect(api.getUsage).toHaveBeenCalledWith('7d', 'api_key'));
  });

  it('renders empty state and handles API error cleanly', async () => {
    const emptyApi = {
      getUsage: vi.fn().mockResolvedValue(
        makeUsageSummary({
          totals: {
            requests: 0,
            inputTokens: 0,
            outputTokens: 0,
            thoughtTokens: 0,
            cachedTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            apiKeyCostUsd: 0,
            apiKeyTokens: 0,
            oauthTokens: 0
          },
          byModel: [],
          byProject: [],
          bySession: []
        })
      )
    } as unknown as DaemonApiClient;

    const { rerender } = render(<UsageSheet open={true} onClose={vi.fn()} api={emptyApi} />);
    await waitFor(() => expect(screen.getByTestId('usage-empty')).toBeInTheDocument());

    const errApi = {
      getUsage: vi.fn().mockRejectedValue(new Error('Usage unavailable'))
    } as unknown as DaemonApiClient;
    rerender(<UsageSheet open={true} onClose={vi.fn()} api={errApi} />);
    await waitFor(() => expect(screen.getByTestId('usage-error')).toHaveTextContent('Usage unavailable'));
  });

  it('opens UsageSheet from top bar button and from SettingsSheet shortcut in App', async () => {
    const user = userEvent.setup();
    const api = {
      getUnlockKey: vi.fn().mockReturnValue(''),
      setUnlockKey: vi.fn(),
      getTwoFactorToken: vi.fn().mockReturnValue(''),
      setTwoFactorToken: vi.fn(),
      getStatus: vi.fn().mockResolvedValue({
        status: 'ok',
        startedAt: new Date().toISOString(),
        client: { cn: 'tester', fingerprint: 'AA11BB22' },
        vault: { unlocked: true, unlockedBy: 'tester', unlockedAt: new Date().toISOString(), authorizedClients: 1, codexConfigured: false },
        activeTaskId: null
      }),
      getModels: vi.fn().mockResolvedValue({ models: [], stale: [] }),
      listSessions: vi.fn().mockResolvedValue({ projects: [], sessions: [] }),
      listQueue: vi.fn().mockResolvedValue({ tasks: [], activeTaskId: null, vault: { unlocked: true, unlockedBy: 'tester', unlockedAt: null, authorizedClients: 1 } }),
      listHostActions: vi.fn().mockResolvedValue({ actions: [], pendingCount: 0 }),
      pushInfo: vi.fn().mockResolvedValue({ publicKey: '', subscribed: false }),
      getUsage: vi.fn().mockResolvedValue(makeUsageSummary()),
      subscribeEvents: vi.fn().mockReturnValue(() => {})
    } as unknown as DaemonApiClient;

    render(<App apiClient={api} />);
    await waitFor(() => expect(screen.getByTestId('usage-btn')).toBeInTheDocument());

    // Open via top bar button
    await user.click(screen.getByTestId('usage-btn'));
    await waitFor(() => expect(screen.getByTestId('usage-sheet')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Close' }));

    // Open via Settings shortcut
    await user.click(screen.getByRole('button', { name: 'Agent and security settings' }));
    await waitFor(() => expect(screen.getByTestId('settings-open-usage-btn')).toBeInTheDocument());
    await user.click(screen.getByTestId('settings-open-usage-btn'));
    await waitFor(() => expect(screen.getByTestId('usage-sheet')).toBeInTheDocument());
  });
});
