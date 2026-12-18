import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { DaemonApiClient, type ProjectRecord, type TaskRecord } from '../src/api/client';
import { CommandSearchModal } from '../src/components/CommandSearchModal';
import { LiveDiffSheet } from '../src/components/LiveDiffSheet';
import { TaskTurn } from '../src/components/TaskTurn';
import { ToolApprovalBanner } from '../src/components/ToolApprovalBanner';
import { ToolPolicySettings } from '../src/components/ToolPolicySettings';
import { UsageSheet } from '../src/components/UsageSheet';

afterEach(() => {
  vi.restoreAllMocks();
});

const SAMPLE_PROJECTS: ProjectRecord[] = [
  { id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-01T00:00:00.000Z' }
];

describe('CommandSearchModal (Cmd/Ctrl+K FTS5 search), LiveDiffSheet, ToolApprovalBanner, Observability & Policies', () => {
  it('searches Korean and English sessions with filters and keyboard navigation in CommandSearchModal', async () => {
    const searchSessions = vi.fn().mockResolvedValue({
      query: '무중단',
      total: 2,
      results: [
        {
          entityType: 'session',
          entityId: 'ses_1',
          sessionId: 'ses_1',
          sessionTitle: '무중단 Blue-Green 배포',
          projectId: 'prj_1',
          projectName: 'milo',
          status: 'active',
          title: '무중단 Blue-Green 배포',
          snippet: '무중단 배포 전환 테스트',
          score: 1.2,
          createdAt: '2026-12-18T00:00:00.000Z'
        },
        {
          entityType: 'task',
          entityId: 'tsk_2',
          sessionId: 'ses_2',
          sessionTitle: 'Zero-502 Reload',
          projectId: 'prj_1',
          projectName: 'milo',
          status: 'completed',
          title: 'Zero-502 Reload',
          snippet: 'Zero 502 cutover verified',
          score: 0.9,
          createdAt: '2026-12-18T01:00:00.000Z'
        }
      ]
    });
    const onSelectSession = vi.fn();
    const onClose = vi.fn();
    const client = { searchSessions } as unknown as DaemonApiClient;

    render(
      <CommandSearchModal
        open={true}
        onClose={onClose}
        client={client}
        projects={SAMPLE_PROJECTS}
        onSelectSession={onSelectSession}
      />
    );

    const input = screen.getByTestId('command-search-input');
    fireEvent.change(input, { target: { value: '무중단' } });
    fireEvent.change(screen.getByLabelText('Filter by project'), { target: { value: 'prj_1' } });
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'completed' } });
    fireEvent.change(screen.getByLabelText('Filter by date'), { target: { value: '7d' } });

    await waitFor(() => {
      expect(searchSessions).toHaveBeenCalled();
      expect(screen.getByTestId('command-search-results')).toBeInTheDocument();
    });

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.click(within(screen.getByTestId('command-search-results')).getAllByRole('option')[1]);
    expect(onSelectSession).toHaveBeenCalledWith('ses_2');
    expect(onClose).toHaveBeenCalled();
  });

  it('renders LiveDiffSheet unified diffs, switches files, and sends Steer comment and Approve verdicts', async () => {
    const getSessionDiff = vi.fn().mockResolvedValue({
      sessionId: 'ses_1',
      diff: {
        directory: 'repos/milo',
        isGitRepo: true,
        branch: 'main',
        totalFiles: 2,
        totalAdditions: 5,
        totalDeletions: 1,
        generatedAt: '2026-12-18T00:00:00.000Z',
        files: [
          {
            path: 'repos/milo/src/a.ts',
            status: 'modified',
            staged: false,
            additions: 2,
            deletions: 1,
            unifiedDiff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n-old\n+new\n+line2',
            truncated: false
          },
          {
            path: 'repos/milo/src/b.ts',
            status: 'untracked',
            staged: false,
            additions: 3,
            deletions: 0,
            unifiedDiff: '--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1,3 @@\n+export const b = 1;',
            truncated: false
          }
        ]
      }
    });
    const commentOnSessionDiff = vi.fn().mockResolvedValue({ delivered: true, mode: 'steer', taskId: 'tsk_1' });
    const onFeedback = vi.fn();
    const client = { getSessionDiff, commentOnSessionDiff } as unknown as DaemonApiClient;

    render(
      <LiveDiffSheet open={true} onClose={vi.fn()} sessionId="ses_1" client={client} onFeedback={onFeedback} />
    );

    await waitFor(() => {
      expect(screen.getByTestId('live-diff-code')).toBeInTheDocument();
    });
    expect(screen.getByText('main')).toBeInTheDocument();
    expect(screen.getByText('+new')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /b\.ts/ }));
    expect(screen.getByText('+export const b = 1;')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('diff-comment-input'), { target: { value: 'Add unit tests' } });
    fireEvent.click(screen.getByTestId('diff-comment-submit'));
    await waitFor(() => {
      expect(commentOnSessionDiff).toHaveBeenCalledWith('ses_1', {
        filePath: 'repos/milo/src/b.ts',
        verdict: 'comment',
        comment: 'Add unit tests'
      });
    });

    fireEvent.click(screen.getByTestId('diff-approve-btn'));
    await waitFor(() => {
      expect(commentOnSessionDiff).toHaveBeenCalledWith('ses_1', {
        filePath: 'repos/milo/src/b.ts',
        verdict: 'approve',
        comment: undefined
      });
    });
    fireEvent.click(screen.getByLabelText('Refresh diff'));
    await waitFor(() => expect(getSessionDiff).toHaveBeenCalledTimes(2));
    expect(onFeedback).toHaveBeenCalled();
  });

  it('handles ToolApprovalBanner approve and deny actions', async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    render(
      <ToolApprovalBanner
        approvals={[
          {
            id: 'apr_1',
            taskId: 'tsk_1',
            sessionId: 'ses_1',
            projectKey: 'prj_1',
            toolName: 'run_command',
            category: 'shell',
            riskLevel: 'critical',
            summary: 'Force push detected — git push --force',
            args: { command: 'git push --force' },
            status: 'pending',
            decisionNote: null,
            decidedBy: null,
            createdAt: '2026-12-18T00:00:00.000Z',
            decidedAt: null
          }
        ]}
        onResolve={onResolve}
      />
    );

    fireEvent.change(screen.getByLabelText('Approval note'), { target: { value: 'No force push' } });
    fireEvent.click(screen.getByTestId('approval-deny-apr_1'));
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith('apr_1', 'denied', 'No force push');
    });
    fireEvent.click(screen.getByTestId('approval-approve-apr_1'));
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith('apr_1', 'approved', 'No force push');
    });
  });

  it('switches UsageSheet to Observability tab and renders latency, tool stats, daily rollup, and timeline', async () => {
    const api = {
      getUsage: vi.fn().mockResolvedValue({
        range: '30d',
        source: 'all',
        apiKeyConfigured: true,
        codexConfigured: false,
        billingNote: 'Live',
        totals: { requests: 1, inputTokens: 100, outputTokens: 50, thoughtTokens: 0, cachedTokens: 0, totalTokens: 150, estimatedCostUsd: 0.002, apiKeyCostUsd: 0.002, apiKeyTokens: 150, oauthTokens: 0 },
        byModel: [],
        byProject: [],
        bySession: [],
        recent: []
      }),
      getObservability: vi.fn().mockResolvedValue({
        range: '30d',
        totals: {
          tasks: 4,
          completedTasks: 3,
          failedTasks: 1,
          taskSuccessRatePct: 75,
          toolCalls: 12,
          toolSuccessRatePct: 91.7,
          avgToolLatencyMs: 42,
          p95ToolLatencyMs: 180,
          totalTokens: 12500,
          estimatedCostUsd: 0.045
        },
        daily: [
          { day: '2026-12-18', requests: 4, totalTokens: 12500, estimatedCostUsd: 0.045, toolCalls: 12, toolSuccessRatePct: 91.7, avgToolLatencyMs: 42 }
        ],
        tools: [
          { toolName: 'read_file', category: 'read', calls: 8, okCount: 8, errorCount: 0, deniedCount: 0, successRatePct: 100, avgLatencyMs: 12, p95LatencyMs: 25 }
        ],
        taskTimeline: [
          {
            taskId: 'tsk_obs_1',
            sessionId: 'ses_1',
            sessionTitle: 'Refactor',
            projectId: 'prj_1',
            projectName: 'milo',
            model: 'gemini-4-neon',
            status: 'completed',
            promptPreview: 'Decompose database module',
            totalTokens: 6000,
            estimatedCostUsd: 0.02,
            toolCalls: 5,
            toolSuccessRatePct: 100,
            avgToolLatencyMs: 30,
            durationMs: 1200,
            createdAt: '2026-12-18T00:00:00.000Z',
            completedAt: '2026-12-18T00:00:01.200Z'
          }
        ]
      })
    } as unknown as DaemonApiClient;

    render(<UsageSheet open={true} onClose={vi.fn()} api={api} />);
    await waitFor(() => expect(api.getObservability).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Observability' }));
    await waitFor(() => expect(screen.getByTestId('observability-panel')).toBeInTheDocument());
    expect(screen.getByTestId('obs-task-success')).toHaveTextContent('75%');
    expect(screen.getByTestId('obs-tool-latency')).toHaveTextContent('42ms');
    expect(screen.getByText('read_file')).toBeInTheDocument();
    expect(screen.getByText('Decompose database module')).toBeInTheDocument();
  });

  it('updates ToolPolicySettings and triggers Fork-from-step and Replay on TaskTurn', async () => {
    const upsertToolPolicy = vi.fn().mockResolvedValue({
      policy: {
        projectKey: 'prj_1',
        readPolicy: 'allow',
        writePolicy: 'ask',
        shellPolicy: 'allow',
        pushPolicy: 'deny',
        requireDangerousShellApproval: true,
        updatedAt: '2026-12-18T00:00:00.000Z'
      }
    });
    const updateCrashRecoveryPolicy = vi.fn().mockResolvedValue({ policy: 'mark_failed' });
    const api = {
      listToolPolicies: vi.fn().mockResolvedValue({
        defaultPolicy: { projectKey: '__global__', readPolicy: 'allow', writePolicy: 'allow', shellPolicy: 'allow', pushPolicy: 'allow', requireDangerousShellApproval: false, updatedAt: '' },
        policies: []
      }),
      getCrashRecoveryPolicy: vi.fn().mockResolvedValue({ policy: 'auto_resume' }),
      upsertToolPolicy,
      updateCrashRecoveryPolicy
    } as unknown as DaemonApiClient;
    const onToast = vi.fn();

    render(<ToolPolicySettings api={api} projects={SAMPLE_PROJECTS} onToast={onToast} />);
    await waitFor(() => expect(screen.getByTestId('tool-policy-settings')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Policy scope'), { target: { value: 'prj_1' } });
    fireEvent.click(screen.getByTestId('policy-writePolicy-ask'));
    await waitFor(() => expect(upsertToolPolicy).toHaveBeenCalledWith('prj_1', { writePolicy: 'ask' }));

    fireEvent.click(screen.getByTestId('policy-dangerous-shell-toggle'));
    await waitFor(() => expect(upsertToolPolicy).toHaveBeenCalledWith('prj_1', { requireDangerousShellApproval: false }));

    fireEvent.click(screen.getByTestId('recovery-mark-failed'));
    await waitFor(() => expect(updateCrashRecoveryPolicy).toHaveBeenCalledWith('mark_failed'));
    fireEvent.click(screen.getByTestId('recovery-auto-resume'));
    await waitFor(() => expect(updateCrashRecoveryPolicy).toHaveBeenCalledWith('auto_resume'));

    // TaskTurn fork & replay
    const onFork = vi.fn();
    const onReplay = vi.fn();
    const failedTask: TaskRecord = {
      id: 'tsk_fail_1',
      sessionId: 'ses_1',
      prompt: 'Run migration',
      status: 'failed',
      position: 1,
      model: 'gemini-4-neon',
      thinkingBudget: 1024,
      clientCn: 'op',
      executionTarget: 'local',
      hostName: 'Cloud VM',
      hostOs: 'cloud',
      peerId: null,
      retryCount: 0,
      maxRetries: 20,
      nextRetryAt: null,
      createdAt: '2026-12-18T00:00:00.000Z',
      startedAt: '2026-12-18T00:00:01.000Z',
      completedAt: '2026-12-18T00:00:02.000Z',
      error: '429 rate limit exceeded'
    };

    render(
      <TaskTurn
        task={failedTask}
        events={[{ id: 1, taskId: 'tsk_fail_1', seq: 1, type: 'tool_call', payload: { name: 'run_command', args: { command: 'up test' } }, createdAt: '2026-12-18T00:00:01.000Z' }]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onForkFromTask={onFork}
        onReplayTask={onReplay}
        onToast={vi.fn()}
        sending={false}
      />
    );

    fireEvent.click(screen.getByTestId('fork-task-tsk_fail_1'));
    expect(onFork).toHaveBeenCalledWith(failedTask, 1);

    fireEvent.click(screen.getByTestId('replay-task-tsk_fail_1'));
    expect(onReplay).toHaveBeenCalledWith(failedTask);
  });

  it('tracks Last-Event-ID across SSE reconnects and suppresses duplicate event IDs', async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const instances: Array<{
      url: string;
      readyState: number;
      listeners: Record<string, Array<(e: unknown) => void>>;
      onopen?: () => void;
      onerror?: () => void;
      close: () => void;
    }> = [];

    class FakeEventSource {
      url: string;
      readyState = 1;
      listeners: Record<string, Array<(e: unknown) => void>> = {};
      onopen?: () => void;
      onerror?: () => void;
      constructor(url: string) {
        this.url = url;
        urls.push(url);
        instances.push(this);
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      close() {
        this.readyState = 2;
      }
    }
    const origEs = (globalThis as { EventSource?: unknown }).EventSource;
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

    try {
      const client = new DaemonApiClient({ baseUrl: 'https://milo.local' });
      const received: number[] = [];
      const unsub = client.subscribeEvents({
        onTaskEvent: ({ event }) => {
          received.push(event.seq);
        }
      });

      expect(urls[0]).toBe('https://milo.local/api/events');
      const es1 = instances[0];
      act(() => {
        es1.listeners.task_event?.[0]?.({
          lastEventId: '42',
          data: JSON.stringify({ taskId: 't1', event: { id: 1, taskId: 't1', seq: 1, type: 'content_delta', payload: { text: 'a' }, createdAt: '' } })
        });
        // Duplicate event with id <= 42 should be ignored
        es1.listeners.task_event?.[0]?.({
          lastEventId: '42',
          data: JSON.stringify({ taskId: 't1', event: { id: 1, taskId: 't1', seq: 1, type: 'content_delta', payload: { text: 'a' }, createdAt: '' } })
        });
      });
      expect(received).toEqual([1]);

      // Simulate closed connection -> reconnect should append ?lastEventId=42
      act(() => {
        es1.readyState = 2;
        es1.onerror?.();
        vi.advanceTimersByTime(1100);
      });
      expect(urls[1]).toBe('https://milo.local/api/events?lastEventId=42');
      unsub();
    } finally {
      (globalThis as { EventSource?: unknown }).EventSource = origEs;
      vi.useRealTimers();
    }
  });

  it('integrates Cmd+K search, Live Diff sheet, SSE tool approvals, fork-from-step, and replay inside App', async () => {
    window.history.replaceState(null, '', '/');
    let sseHandlers: Record<string, (data: unknown) => void> = {};
    const project = { id: 'prj_1', name: 'milo', directory: 'repos/milo', createdAt: '2026-12-18T00:00:00.000Z' };
    const session = {
      id: 'ses_int_1', projectId: 'prj_1', projectName: 'milo', projectDirectory: 'repos/milo',
      title: 'Observability Session', parentSessionId: null, parentSessionTitle: null,
      branchedFromTaskId: null, branchedAt: null, branchCount: 0,
      createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
      taskCount: 1, runningCount: 0, queuedCount: 0,
      executionTarget: 'local' as const, hostName: 'Cloud VM', hostOs: 'cloud' as const, peerId: null, federatedActiveCount: 0
    };
    const failedTask: TaskRecord = {
      id: 'tsk_int_fail', sessionId: 'ses_int_1', prompt: 'Check build', status: 'failed', position: 1,
      model: 'gemini-4-neon', thinkingBudget: 1024, clientCn: 'op',
      executionTarget: 'local', hostName: 'Cloud VM', hostOs: 'cloud', peerId: null,
      retryCount: 0, maxRetries: 20, nextRetryAt: null,
      createdAt: '2026-12-18T00:00:00.000Z', startedAt: '2026-12-18T00:00:01.000Z', completedAt: '2026-12-18T00:00:02.000Z',
      error: 'Build failed'
    };
    const replayTask = vi.fn().mockResolvedValue({ task: { ...failedTask, id: 'tsk_int_replay', status: 'queued', error: null }, replayedFromTaskId: failedTask.id });
    const branchSession = vi.fn().mockResolvedValue({ session: { ...session, id: 'ses_int_fork', parentSessionId: session.id, title: 'Forked' }, task: null });
    const resolveToolApproval = vi.fn().mockResolvedValue({ approval: { id: 'apr_live', status: 'approved' } });
    const getSessionDiff = vi.fn().mockResolvedValue({
      sessionId: 'ses_int_1',
      diff: { directory: 'repos/milo', isGitRepo: true, branch: 'main', totalFiles: 0, totalAdditions: 0, totalDeletions: 0, files: [], generatedAt: '2026-12-18T00:00:00.000Z' }
    });
    const searchSessions = vi.fn().mockResolvedValue({ query: 'Observability', total: 0, results: [] });

    const mockApi = {
      getUnlockKey: () => 'k',
      getStatus: vi.fn().mockResolvedValue({
        status: 'ok', startedAt: '2026-12-18T00:00:00.000Z',
        client: { cn: 'op', fingerprint: 'fp' },
        vault: { unlocked: true, geminiConfigured: true, codexConfigured: false, clientCount: 1 },
        activeTaskId: null
      }),
      listSessions: vi.fn().mockResolvedValue({ projects: [project], sessions: [session] }),
      listQueue: vi.fn().mockResolvedValue({ tasks: [failedTask], activeTaskId: null, vault: { unlocked: true, geminiConfigured: true, codexConfigured: false, clientCount: 1 } }),
      getTaskDetail: vi.fn().mockResolvedValue({ task: { ...failedTask, events: [], steerings: [] } }),
      getModels: vi.fn().mockResolvedValue({ models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['high'], defaultEffort: 'high' }], providers: [{ id: 'gemini', label: 'Gemini', available: true }], stale: [] }),
      listHostActions: vi.fn().mockResolvedValue({ actions: [], pendingCount: 0 }),
      listJobWatches: vi.fn().mockResolvedValue({ watches: [], activeCount: 0 }),
      listToolApprovals: vi.fn().mockResolvedValue({ approvals: [], pendingCount: 0 }),
      searchSessions,
      getSessionDiff,
      replayTask,
      branchSession,
      resolveToolApproval,
      setUnauthorizedHandler: vi.fn(),
      subscribeEvents: vi.fn((h) => { sseHandlers = h as Record<string, (d: unknown) => void>; return () => {}; })
    } as unknown as DaemonApiClient;

    render(<App apiClient={mockApi} />);
    await waitFor(() => expect(screen.getByText('Observability Session')).toBeInTheDocument());

    // Open Cmd+K search via keyboard shortcut and via top bar button
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId('command-search-modal')).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText('Close'));

    // Enter session view
    fireEvent.click(screen.getByText('Observability Session'));
    await waitFor(() => expect(screen.getByTestId('session-diff-btn')).toBeInTheDocument());

    // Open Live Diff Sheet
    fireEvent.click(screen.getByTestId('session-diff-btn'));
    await waitFor(() => expect(getSessionDiff).toHaveBeenCalledWith('ses_int_1'));
    fireEvent.click(screen.getByLabelText('Close'));

    // Emit live tool approval request over SSE and approve it
    act(() => {
      sseHandlers.onToolApprovalRequested?.({
        approval: {
          id: 'apr_live', taskId: 'tsk_int_fail', sessionId: 'ses_int_1', projectKey: 'prj_1',
          toolName: 'run_command', category: 'shell', riskLevel: 'critical',
          summary: 'rm -rf /tmp/test', args: { command: 'rm -rf /tmp/test' },
          status: 'pending', decisionNote: null, decidedBy: null, createdAt: '2026-12-18T00:00:00.000Z', decidedAt: null
        },
        pendingCount: 1
      });
    });
    await waitFor(() => expect(screen.getByTestId('approval-approve-apr_live')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('approval-approve-apr_live'));
    await waitFor(() => expect(resolveToolApproval).toHaveBeenCalledWith('apr_live', 'approved', undefined));

    // Replay & Fork from turn
    fireEvent.click(screen.getByTestId('replay-task-tsk_int_fail'));
    await waitFor(() => expect(replayTask).toHaveBeenCalledWith('tsk_int_fail'));

    fireEvent.click(screen.getByTestId('fork-task-tsk_int_fail'));
    await waitFor(() => expect(branchSession).toHaveBeenCalledWith('ses_int_1', { fromTaskId: 'tsk_int_fail' }));
  });
});
