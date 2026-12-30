import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskEventRecord, TaskRecord } from '../src/api/client';
import { TaskTurn } from '../src/components/TaskTurn';
import { friendlyModelName, modelLabel, summarizeProviderFailover } from '../src/utils/formatError';

afterEach(() => {
  cleanup();
});

const NEON = 'agy:gemini-4-neon';
const OPUS = 'agy:claude-opus-5-5';

function statusEvent(id: number, payload: Record<string, unknown>): TaskEventRecord {
  return { id, taskId: 'tsk_fo', seq: id, type: 'status', payload, createdAt: '2026-12-30T00:00:00.000Z' } as TaskEventRecord;
}

function baseTask(overrides: Partial<TaskRecord>): TaskRecord {
  return {
    id: 'tsk_fo',
    sessionId: 'ses_1',
    prompt: 'Refactor the queue',
    status: 'running',
    position: 1,
    model: OPUS,
    thinkingBudget: 4096,
    clientCn: 'phone',
    retryCount: 1,
    maxRetries: 0,
    nextRetryAt: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    startedAt: '2026-12-30T00:00:01.000Z',
    completedAt: null,
    error: null,
    ...overrides
  } as TaskRecord;
}

const failoverEvents = [
  statusEvent(1, { status: 'running' }),
  statusEvent(2, { status: 'queued', reason: 'provider_failover', failoverFrom: NEON, failoverTo: OPUS, failoverReason: 'quota_limit' }),
  statusEvent(3, { status: 'running' })
];

describe('AGY provider failover notice', () => {
  it('formats friendly model names', () => {
    expect(friendlyModelName(NEON)).toBe('Gemini Neon');
    expect(friendlyModelName(OPUS)).toBe('Claude Opus 5.5');
    expect(friendlyModelName('agy:claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
    expect(friendlyModelName('claude:claude-opus-4')).toBe('Claude Opus 4');
    expect(friendlyModelName('codex:gpt-6.3-astra')).toBe(modelLabel('codex:gpt-6.3-astra'));
  });

  it('summarizes failover state from status events', () => {
    expect(summarizeProviderFailover(failoverEvents, { status: 'running', model: OPUS })?.text).toBe(
      'Gemini Neon quota reached. Continuing on Claude Opus 5.5.'
    );
    expect(summarizeProviderFailover(failoverEvents, { status: 'completed', model: OPUS })?.text).toBe(
      'Gemini Neon quota reached. Completed on Claude Opus 5.5.'
    );
    expect(summarizeProviderFailover(failoverEvents, { status: 'failed', model: OPUS })?.text).toBe(
      'Gemini Neon quota reached. Ran on Claude Opus 5.5.'
    );
    const cooldown = [
      statusEvent(1, { status: 'running', reason: 'provider_failover', failoverFrom: NEON, failoverTo: OPUS, failoverReason: 'primary_cooldown' })
    ];
    expect(summarizeProviderFailover(cooldown, { status: 'running', model: OPUS })?.text).toBe(
      'Gemini Neon is at its quota limit. Running on Claude Opus 5.5.'
    );
    // Back on the original model, recovered primary, or superseded by quota_exhausted -> no failover notice.
    expect(summarizeProviderFailover(failoverEvents, { status: 'running', model: NEON })).toBeNull();
    expect(
      summarizeProviderFailover(
        [statusEvent(1, { status: 'running', reason: 'provider_failover', failoverFrom: OPUS, failoverTo: NEON, failoverReason: 'primary_recovered' })],
        { status: 'running', model: NEON }
      )
    ).toBeNull();
    expect(
      summarizeProviderFailover([...failoverEvents, statusEvent(4, { status: 'queued', reason: 'quota_exhausted' })], { status: 'queued', model: OPUS })
    ).toBeNull();
    expect(summarizeProviderFailover([statusEvent(1, { status: 'queued', reason: 'provider_failover' })], { status: 'queued', model: OPUS })).toBeNull();
    expect(summarizeProviderFailover([], { status: 'running', model: OPUS })).toBeNull();
  });

  it('renders the failover notice in TaskTurn', () => {
    render(
      <TaskTurn
        task={baseTask({})}
        events={failoverEvents}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onToast={vi.fn()}
        sending={false}
      />
    );
    const notice = screen.getByTestId('provider-failover-tsk_fo');
    expect(notice.textContent).toBe('Gemini Neon quota reached. Continuing on Claude Opus 5.5.');
  });

  it('labels the retry card when every AGY candidate is at its quota limit', () => {
    render(
      <TaskTurn
        task={baseTask({
          status: 'queued',
          model: NEON,
          retryCount: 3,
          nextRetryAt: new Date(Date.now() + 120_000).toISOString(),
          lastError: 'AGY rate limit or quota reached. Try again later.'
        })}
        events={[...failoverEvents, statusEvent(4, { status: 'queued', reason: 'quota_exhausted', nextRetryAt: 'x' })]}
        onOpenFile={vi.fn()}
        onReuse={vi.fn()}
        onRetryNow={vi.fn()}
        onToast={vi.fn()}
        sending={false}
      />
    );
    expect(screen.getByText(/All models at quota limit - Auto-retrying \(#3\)/i)).toBeTruthy();
    expect(screen.queryByTestId('provider-failover-tsk_fo')).toBeNull();
  });
});
