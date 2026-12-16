import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonApiClient, type JobWatchSnapshot, type TaskRecord } from '../src/api/client';
import { JobWatchesSheet } from '../src/components/JobWatchesSheet';
import { TaskTurn } from '../src/components/TaskTurn';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_WATCHES: JobWatchSnapshot[] = [
  {
    id: 'wat_aaa111',
    jobId: 'job_1234567890',
    sessionId: 'ses_train1',
    model: 'gemini-4-neon',
    thinkingBudget: 4096,
    clientCn: 'iphone',
    notifyFingerprint: 'fp1',
    label: '7-day LLM pretraining',
    goal: 'Train checkpoint for 7 days and restart on OOM',
    handoffNote: 'Epoch 12/100 steady, loss=1.21, checking every 2h',
    status: 'active',
    checkIntervalSec: 7200,
    nextCheckAt: new Date(Date.now() + 3600_000).toISOString(),
    stallThresholdSec: 1800,
    errorPatterns: ['FATAL', 'CUDA out of memory'],
    maxRestarts: 3,
    restartCount: 1,
    checkCount: 5,
    lastCheckedAt: new Date(Date.now() - 3600_000).toISOString(),
    lastLogBytes: 2048,
    lastWakeReason: 'scheduled',
    activeTaskId: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    completedAt: null,
    nextCheckInSec: 3600,
    job: {
      id: 'job_1234567890',
      label: '7-day LLM pretraining',
      command: 'python train.py',
      cwd: '/workspace/repos/ml',
      pid: 4242,
      status: 'running',
      startedAt: '2026-12-10T00:00:00.000Z',
      endedAt: null,
      exitCode: null,
      signal: null,
      logPath: '/tmp/output.log',
      alive: true,
      elapsedSec: 172800,
      logBytes: 2048,
      lastOutputAt: '2026-12-16T00:00:00.000Z',
      silentSec: 45,
      rssMb: 512.4,
      tail: 'epoch=12 step=4800 loss=1.21'
    }
  },
  {
    id: 'wat_bbb222',
    jobId: 'job_abcdef1234',
    sessionId: null,
    model: 'gemini-4-neon',
    thinkingBudget: 2048,
    clientCn: 'iphone',
    notifyFingerprint: null,
    label: 'Nightly benchmark',
    goal: 'Complete full benchmark suite',
    handoffNote: 'Finished cleanly',
    status: 'completed',
    checkIntervalSec: 300,
    nextCheckAt: '2026-12-15T12:00:00.000Z',
    stallThresholdSec: 900,
    errorPatterns: [],
    maxRestarts: 2,
    restartCount: 0,
    checkCount: 4,
    lastCheckedAt: '2026-12-15T12:00:00.000Z',
    lastLogBytes: 512,
    lastWakeReason: 'process_exited',
    activeTaskId: null,
    createdAt: '2026-12-15T10:00:00.000Z',
    updatedAt: '2026-12-15T12:00:00.000Z',
    completedAt: '2026-12-15T12:00:00.000Z',
    nextCheckInSec: null,
    job: {
      id: 'job_abcdef1234',
      label: 'Nightly benchmark',
      command: 'npm run bench',
      cwd: '/workspace/repos/up',
      pid: 9999,
      status: 'exited',
      startedAt: '2026-12-15T10:00:00.000Z',
      endedAt: '2026-12-15T12:00:00.000Z',
      exitCode: 0,
      signal: null,
      logPath: '/tmp/bench.log',
      alive: false,
      elapsedSec: 7200,
      logBytes: 512,
      lastOutputAt: '2026-12-15T12:00:00.000Z',
      silentSec: 0,
      rssMb: null,
      tail: 'All benchmarks passed'
    }
  }
];

describe('JobWatchesSheet and DaemonApiClient job watches', () => {
  it('renders active long-running watches, toggles log output, filters All, and triggers controls', async () => {
    const onClose = vi.fn();
    const onCheckNow = vi.fn().mockResolvedValue(undefined);
    const onUpdateWatch = vi.fn().mockResolvedValue(undefined);
    const onOpenSession = vi.fn();

    const { rerender } = render(
      <JobWatchesSheet
        open={false}
        watches={SAMPLE_WATCHES}
        onClose={onClose}
        onCheckNow={onCheckNow}
        onUpdateWatch={onUpdateWatch}
        onOpenSession={onOpenSession}
      />
    );
    expect(screen.queryByTestId('job-watches-sheet')).toBeNull();

    rerender(
      <JobWatchesSheet
        open={true}
        watches={SAMPLE_WATCHES}
        onClose={onClose}
        onCheckNow={onCheckNow}
        onUpdateWatch={onUpdateWatch}
        onOpenSession={onOpenSession}
      />
    );

    expect(screen.getByTestId('job-watches-sheet')).toBeTruthy();
    expect(screen.getByText('7-day LLM pretraining')).toBeTruthy();
    expect(screen.queryByText('Nightly benchmark')).toBeNull();

    // Toggle log output
    fireEvent.click(screen.getByRole('button', { name: /View recent output/i }));
    expect(screen.getByText(/epoch=12 step=4800 loss=1.21/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Hide recent output/i }));
    expect(screen.queryByText(/epoch=12 step=4800 loss=1.21/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Check Now/i }));
    await waitFor(() => expect(onCheckNow).toHaveBeenCalledWith('wat_aaa111'));

    fireEvent.click(screen.getByRole('button', { name: /Pause/i }));
    await waitFor(() => expect(onUpdateWatch).toHaveBeenCalledWith('wat_aaa111', { status: 'paused' }));

    fireEvent.click(screen.getByRole('button', { name: /Stop/i }));
    await waitFor(() => expect(onUpdateWatch).toHaveBeenCalledWith('wat_aaa111', { status: 'cancelled', stopJob: true }));

    fireEvent.click(screen.getByRole('button', { name: /Open Chat/i }));
    expect(onOpenSession).toHaveBeenCalledWith('ses_train1');

    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/i }));
    expect(screen.getByText('Nightly benchmark')).toBeTruthy();

    rerender(
      <JobWatchesSheet
        open={true}
        watches={[]}
        onClose={onClose}
        onCheckNow={onCheckNow}
        onUpdateWatch={onUpdateWatch}
      />
    );
    expect(screen.getByTestId('job-watches-empty')).toBeTruthy();
  });

  it('calls /api/jobs and /api/job-watches endpoints and handles SSE job_watches_updated', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          jobs: [SAMPLE_WATCHES[0].job],
          job: SAMPLE_WATCHES[0].job,
          watches: SAMPLE_WATCHES,
          watch: SAMPLE_WATCHES[0],
          taskId: 'tsk_check1',
          deleted: 'wat_aaa111',
          activeCount: 1
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    await api.listJobs();
    await api.stopJob('job_1234567890');
    const list = await api.listJobWatches('all');
    expect(list.activeCount).toBe(1);
    await api.triggerJobWatchCheckNow('wat_aaa111');
    await api.updateJobWatch('wat_aaa111', { status: 'paused' });
    await api.deleteJobWatch('wat_aaa111', true);
    expect(fetchMock).toHaveBeenCalledTimes(6);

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
    const onJobWatchesUpdated = vi.fn();
    const unsub = api.subscribeEvents({ onJobWatchesUpdated });
    listeners.get('job_watches_updated')?.({
      data: JSON.stringify({ watches: SAMPLE_WATCHES, activeCount: 1 })
    } as MessageEvent);
    expect(onJobWatchesUpdated).toHaveBeenCalledWith({ watches: SAMPLE_WATCHES, activeCount: 1 });
    unsub();
  });

  it('renders autonomous job check-in prompts as a compact collapsible banner in TaskTurn', () => {
    const checkInTask: TaskRecord = {
      id: 'tsk_checkin_1',
      prompt: [
        '[Autonomous Long-Running Job Check-In: error_pattern]',
        'Wake reason: Matched error pattern "CUDA out of memory" in new job output.',
        'Watch ID: wat_aaa111',
        'Job ID: job_1234567890',
        'Label: 7-day LLM pretraining',
        'Goal: Train checkpoint for 7 days',
        'Check #6 | Restarts used: 1/3',
        '',
        'Supervisor instructions: diagnose and restart.'
      ].join('\n'),
      model: 'gemini-4-neon',
      thinkingBudget: 4096,
      status: 'completed',
      sessionId: 'ses_train1',
      position: 1,
      clientCn: 'supervisor',
      createdAt: '2026-12-16T00:00:00.000Z',
      startedAt: '2026-12-16T00:00:01.000Z',
      completedAt: '2026-12-16T00:00:10.000Z'
    };

    render(
      <TaskTurn
        task={checkInTask}
        events={[
          {
            id: 1,
            taskId: 'tsk_checkin_1',
            type: 'content',
            payload: { text: 'Detected OOM, lowered batch size, and restarted training.' },
            createdAt: '2026-12-16T00:00:08.000Z'
          }
        ]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onToast={vi.fn()}
        sending={false}
      />
    );

    expect(screen.getByTestId('checkin-banner-tsk_checkin_1')).toBeTruthy();
    expect(screen.getByText('Error detected')).toBeTruthy();
    expect(screen.getByText(/7-day LLM pretraining · Check #6/)).toBeTruthy();
    expect(screen.queryByText(/Supervisor instructions: diagnose and restart/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Reuse prompt/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Error detected/i }));
    expect(screen.getByText(/Supervisor instructions: diagnose and restart/)).toBeTruthy();
  });
});
