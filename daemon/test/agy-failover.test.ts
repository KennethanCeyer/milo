import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgyFailoverController,
  DEFAULT_AGY_FAILOVER_MODELS,
  DEFAULT_AGY_PRIMARY_COOLDOWN_MS,
  normalizeAgyModelId,
  parseAgyFailoverModels,
  resolveAgyFailoverCandidates,
  resolveAgyPrimaryCooldownMs,
  selectNearestEffort
} from '../src/agent/agy-failover.js';
import {
  extractQuotaResetHint,
  isProviderQuotaError,
  isTransientProviderError,
  parseQuotaResetDelayMs
} from '../src/agent/errors.js';
import { loadAgyModelCatalog } from '../src/agent/cli-agents.js';
import type { ModelOption } from '../src/agent/models.js';
import { AgentRunner } from '../src/agent/runner.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { DaemonDatabase } from '../src/db/database.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { QueueManager } from '../src/queue/manager.js';

const NEON = 'agy:gemini-4-neon';
const OPUS = 'agy:claude-opus-5-5';
const SONNET = 'agy:claude-sonnet-5-5';

const CATALOG: ModelOption[] = [
  { id: NEON, label: 'Gemini Neon', provider: 'agy', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
  { id: OPUS, label: 'Claude Opus 5.5', provider: 'agy', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: SONNET, label: 'Claude Sonnet 5.5', provider: 'agy', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }
];

const QUOTA_MSG = 'AGY rate limit or quota reached. Try again later.';

const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RunParams {
  taskId: string;
  prompt: string;
  model: string;
  effort?: string;
  resumeNotice?: string | null;
  fallbackResumeSummary?: string | null;
  priorTurns?: Array<{ prompt: string; answer: string }>;
  signal: AbortSignal;
  callbacks: {
    onContentDelta: (t: string) => void;
    onToolCall: (name: string, args: Record<string, unknown>) => void;
    onToolResult: (name: string, res: Record<string, unknown>) => void;
  };
}

function makeVault(): RuntimeKeyVault {
  const fp = 'a'.repeat(64);
  const { vault, clientUnlockKeys } = createEncryptedVault('gemini-key', [{ label: 'dev', fingerprint: fp }]);
  const runtime = new RuntimeKeyVault(vault);
  runtime.unlock(fp, clientUnlockKeys.dev);
  return runtime;
}

function makeHarness(opts: {
  run: (p: RunParams) => Promise<void>;
  cooldownMs?: number;
  retryMaxDelayMs?: number;
  db?: DaemonDatabase;
  vault?: RuntimeKeyVault;
  ws?: WorkspaceManager;
  catalog?: ModelOption[] | null;
}) {
  const tmp = mkTemp('milo-agy-failover-');
  const ws = opts.ws ?? new WorkspaceManager(tmp);
  const db = opts.db ?? new DaemonDatabase(':memory:');
  const vault = opts.vault ?? makeVault();
  const calls: RunParams[] = [];
  const runner = {
    getWorkspace: () => ws,
    async runTask(params: RunParams): Promise<void> {
      calls.push(params);
      await opts.run(params);
    }
  } as unknown as AgentRunner;
  const failover = new AgyFailoverController({
    loadCatalog: async () => (opts.catalog === undefined ? CATALOG : opts.catalog),
    configuredModels: [...DEFAULT_AGY_FAILOVER_MODELS],
    primaryCooldownMs: opts.cooldownMs ?? DEFAULT_AGY_PRIMARY_COOLDOWN_MS
  });
  const queue = new QueueManager({
    db,
    vault,
    runner,
    autoLockOnDrain: false,
    retryBaseDelayMs: 25,
    retryMaxDelayMs: opts.retryMaxDelayMs ?? 200,
    agyFailover: failover
  });
  return { db, queue, ws, vault, calls, failover };
}

function statusEvents(db: DaemonDatabase, taskId: string) {
  return db.getTaskEvents(taskId).filter((e) => e.type === 'status').map((e) => e.payload);
}

function assertNeverFailedOrCancelled(db: DaemonDatabase, taskIds: string[]) {
  for (const id of taskIds) {
    const statuses = statusEvents(db, id).map((p) => p.status);
    expect(statuses).not.toContain('failed');
    expect(statuses).not.toContain('cancelled');
  }
}

describe('AGY quota detection (shared by cli-agents and queue manager)', () => {
  it('classifies AGY/Gemini/Claude quota wording as quota', () => {
    const quota = [
      QUOTA_MSG,
      'rate limit or quota reached. Try again later.',
      'HTTP 429 RESOURCE_EXHAUSTED: Individual quota reached. Resets in 4h15m.',
      'Usage limit reached for gemini-4-neon',
      'Too Many Requests',
      'You have exhausted your capacity on this model. Your quota will reset after 2h.',
      'request was rate-limited by upstream',
      'Your credit balance is too low',
      'resource exhausted'
    ];
    for (const msg of quota) {
      expect(isProviderQuotaError(new Error(msg)), msg).toBe(true);
      expect(isTransientProviderError(new Error(msg)), msg).toBe(true);
    }
    expect(isProviderQuotaError(Object.assign(new Error('upstream error'), { status: 429 }))).toBe(true);
    expect(isProviderQuotaError('quota exceeded')).toBe(true);
  });

  it('never misclassifies 5xx, network, overload, timeout or stream stalls as quota', () => {
    const nonQuota = [
      'AGY temporarily unavailable or connection interrupted. Try again later.',
      'HTTP 503 Service Unavailable: upstream ECONNRESET',
      '502 Bad Gateway',
      'fetch failed (ECONNRESET: socket hang up)',
      'STREAM_STALLED: no data received for 180s',
      'Model is overloaded, please retry',
      'Model is at capacity right now',
      'AGY timed out before completing the request.',
      'getaddrinfo EAI_AGAIN generativelanguage.googleapis.com',
      'Request took 4290ms'
    ];
    for (const msg of nonQuota) {
      expect(isProviderQuotaError(new Error(msg)), msg).toBe(false);
    }
    expect(isProviderQuotaError('')).toBe(false);
  });

  it('extracts reset hints and converts them to cooldown delays', () => {
    const now = Date.UTC(2026, 11, 30, 13, 0, 0);
    expect(extractQuotaResetHint('quota reached. Resets in 4h15m.')).toBe('Resets in 4h15m');
    expect(parseQuotaResetDelayMs('quota reached. Resets in 4h15m.', now)).toBe(4.25 * 3_600_000);
    expect(parseQuotaResetDelayMs('Resets in 2 hours, 15 minutes', now)).toBe(2.25 * 3_600_000);
    // Exact sanitized message observed on the live Milo VM for an exhausted Neon quota.
    const live = 'AGY rate limit or quota reached (Resets in 103h11m53s). Try again later.';
    expect(isProviderQuotaError(live)).toBe(true);
    expect(extractQuotaResetHint(live)).toBe('Resets in 103h11m53s');
    expect(parseQuotaResetDelayMs(live, now)).toBe(103 * 3_600_000 + 11 * 60_000 + 53_000);
    expect(parseQuotaResetDelayMs('Retry after 1 day and 3 hours', now)).toBe(27 * 3_600_000);
    expect(parseQuotaResetDelayMs('please try again in 90 seconds', now)).toBe(90_000);
    expect(parseQuotaResetDelayMs('AGY rate limit or quota reached (resets in 30m). Try again later.', now)).toBe(1_800_000);
    expect(parseQuotaResetDelayMs('Resets at 14:00 UTC', now)).toBe(3_600_000);
    expect(parseQuotaResetDelayMs('Resets at 12:30 UTC', now)).toBe(23.5 * 3_600_000);
    expect(parseQuotaResetDelayMs('Resets at 25:61', now)).toBeNull();
    expect(parseQuotaResetDelayMs(QUOTA_MSG, now)).toBeNull();
    expect(extractQuotaResetHint('nothing here')).toBeNull();
  });
});

describe('AGY failover candidate resolution', () => {
  it('parses MILO_AGY_FAILOVER_MODELS with normalization, de-duplication and opt-out', () => {
    expect(parseAgyFailoverModels(undefined)).toEqual([OPUS, SONNET]);
    expect(parseAgyFailoverModels('   ')).toEqual([OPUS, SONNET]);
    expect(parseAgyFailoverModels('claude-sonnet-5-5, agy:claude-opus-5-5 ,agy:claude-sonnet-5-5')).toEqual([SONNET, OPUS]);
    expect(parseAgyFailoverModels('codex:gpt-6.3-astra,claude:claude-opus-4-6,../evil,agy:bad slug,agy:gemini-4-carbon')).toEqual([
      'agy:gemini-4-carbon'
    ]);
    expect(parseAgyFailoverModels('none')).toEqual([]);
    expect(parseAgyFailoverModels('off')).toEqual([]);
    expect(normalizeAgyModelId('agy')).toBe('agy');
    expect(normalizeAgyModelId('')).toBeNull();
    expect(normalizeAgyModelId('agy:')).toBeNull();
  });

  it('excludes the primary model, models missing from the catalog and duplicates; reads the env var', () => {
    expect(resolveAgyFailoverCandidates(NEON, { configured: [OPUS, OPUS, NEON, SONNET], catalog: CATALOG })).toEqual([OPUS, SONNET]);
    expect(resolveAgyFailoverCandidates(NEON, { configured: [OPUS, 'agy:claude-haiku-9', SONNET], catalog: CATALOG })).toEqual([OPUS, SONNET]);
    expect(resolveAgyFailoverCandidates(NEON, { configured: [OPUS, 'agy:claude-haiku-9'], catalog: null })).toEqual([OPUS, 'agy:claude-haiku-9']);
    expect(resolveAgyFailoverCandidates(OPUS, { configured: [OPUS, SONNET], catalog: CATALOG })).toEqual([SONNET]);
    vi.stubEnv('MILO_AGY_FAILOVER_MODELS', 'agy:claude-sonnet-5-5,agy:claude-opus-5-5');
    expect(resolveAgyFailoverCandidates(NEON, { catalog: CATALOG })).toEqual([SONNET, OPUS]);
    vi.stubEnv('MILO_AGY_FAILOVER_MODELS', 'none');
    expect(resolveAgyFailoverCandidates(NEON)).toEqual([]);
  });

  it('maps efforts to the nearest supported level and parses the primary cooldown', () => {
    const opusEfforts = ['low', 'medium', 'high'];
    expect(selectNearestEffort('xhigh', opusEfforts)).toBe('high');
    expect(selectNearestEffort('max', ['low', 'medium'])).toBe('medium');
    expect(selectNearestEffort('low', opusEfforts)).toBe('low');
    expect(selectNearestEffort(undefined, opusEfforts)).toBe('high');
    expect(selectNearestEffort('auto', opusEfforts)).toBe('high');
    expect(selectNearestEffort('medium', null)).toBe('medium');
    expect(selectNearestEffort('high', ['auto'])).toBe('auto');
    expect(resolveAgyPrimaryCooldownMs(undefined)).toBe(600_000);
    expect(resolveAgyPrimaryCooldownMs('120000')).toBe(120_000);
    expect(resolveAgyPrimaryCooldownMs('5')).toBe(1000);
    expect(resolveAgyPrimaryCooldownMs('abc')).toBe(600_000);
    expect(resolveAgyPrimaryCooldownMs('-1')).toBe(600_000);
  });

  it('tracks cooldowns from reset hints (or the default) and returns to the primary after expiry', async () => {
    let now = 1_000_000;
    const ctl = new AgyFailoverController({
      loadCatalog: async () => CATALOG,
      configuredModels: [OPUS, SONNET],
      primaryCooldownMs: 600_000,
      now: () => now
    });
    await ctl.resolveChain(NEON);
    expect(ctl.selectStartModel(NEON)).toBe(NEON);

    ctl.markExhausted(NEON, ctl.computeCooldownUntil('AGY rate limit or quota reached (resets in 30m). Try again later.'));
    expect(ctl.exhaustedUntil(NEON)).toBe(now + 1_800_000);
    expect(ctl.selectStartModel(NEON)).toBe(OPUS);
    expect(ctl.effortFor(OPUS, NEON, 'xhigh')).toBe('high');
    expect(ctl.effortFor(NEON, NEON, 'xhigh')).toBe('xhigh');

    ctl.markExhausted(OPUS, ctl.computeCooldownUntil(QUOTA_MSG));
    expect(ctl.exhaustedUntil(OPUS)).toBe(now + 600_000);
    expect(ctl.selectStartModel(NEON)).toBe(SONNET);
    ctl.markExhausted(SONNET, now + 60_000);
    expect(ctl.selectStartModel(NEON)).toBe(NEON);
    expect(ctl.soonestExpiry([NEON, OPUS, SONNET])).toBe(now + 60_000);
    expect(ctl.listExhausted().map((e) => e.model).sort()).toEqual([OPUS, SONNET, NEON].sort());

    now += 600_001;
    expect(ctl.selectStartModel(NEON)).toBe(OPUS);
    now += 1_200_000;
    expect(ctl.selectStartModel(NEON)).toBe(NEON);
    expect(ctl.isExhausted(NEON)).toBe(false);
    ctl.markExhausted(NEON, now + 5000);
    ctl.clearExhausted(NEON);
    expect(ctl.isExhausted(NEON)).toBe(false);
  });

  it('caches the catalog, filters candidates against it, and tolerates loader failures/timeouts', async () => {
    let loads = 0;
    const ctl = new AgyFailoverController({
      loadCatalog: async () => {
        loads += 1;
        return CATALOG.filter((m) => m.id !== SONNET);
      },
      configuredModels: [OPUS, SONNET]
    });
    expect(await ctl.resolveChain(NEON)).toEqual([NEON, OPUS]);
    expect(await ctl.resolveChain(NEON)).toEqual([NEON, OPUS]);
    expect(loads).toBe(1);
    expect(ctl.resolveChainCached(NEON)).toEqual([NEON, OPUS]);

    const failing = new AgyFailoverController({
      loadCatalog: async () => {
        throw new Error('agy models failed');
      },
      configuredModels: [OPUS, SONNET]
    });
    expect(await failing.resolveChain(NEON)).toEqual([NEON, OPUS, SONNET]);

    const slow = new AgyFailoverController({
      loadCatalog: () => new Promise((resolve) => setTimeout(() => resolve(CATALOG), 400)),
      configuredModels: [OPUS],
      catalogTimeoutMs: 50
    });
    expect(await slow.getCatalog()).toBeNull();
    expect(new AgyFailoverController().isEligible('codex:gpt-6.3-astra')).toBe(false);
    expect(await new AgyFailoverController().getCatalog()).toBeNull();
  });
});

describe('Strict per-session ordering for re-queued tasks', () => {
  it('pins a re-queued task to its session lane head and blocks the lane while it waits for retry', () => {
    const db = new DaemonDatabase(':memory:');
    try {
      const sesA = db.createSession({ projectId: null, title: 'A' });
      const sesB = db.createSession({ projectId: null, title: 'B' });
      const base = { model: NEON, thinkingBudget: 0, clientCn: 'dev' };
      const other = db.createTask({ ...base, prompt: 'other', sessionId: sesB.id });
      const a1 = db.createTask({ ...base, prompt: 'a1', sessionId: sesA.id });
      expect(db.claimTaskForExecution(a1.id, 'owner-1')).toBe(true);
      const a2 = db.createTask({ ...base, prompt: 'a2', sessionId: sesA.id });
      db.reorderQueuedTasks([a2.id, other.id]);
      expect(db.getTask(a2.id)!.position).toBeLessThan(db.getTask(a1.id)!.position);

      const future = new Date(Date.now() + 60_000).toISOString();
      db.scheduleTaskRetry(a1.id, future, QUOTA_MSG);
      expect(db.getTask(a1.id)!.position).toBeLessThan(db.getTask(a2.id)!.position);
      // a1 waits for backoff: session A lane is blocked, so a2 must NOT overtake it; session B is still served.
      expect(db.getNextQueuedTask()?.id).toBe(other.id);
      expect(db.getNextQueuedTask([sesB.id])).toBeNull();
      db.clearTaskRetryBackoff(a1.id);
      expect(db.getNextQueuedTask()?.id).toBe(a1.id);

      // Restart pause and crash recovery keep the same lane-head guarantee.
      expect(db.claimTaskForExecution(a1.id, 'owner-1')).toBe(true);
      db.reorderQueuedTasks([a2.id, other.id]);
      db.pauseTasksOwnedBy('owner-1', [a1.id]);
      expect(db.getNextQueuedTask()?.id).toBe(a1.id);
      expect(db.claimTaskForExecution(a1.id, 'owner-1')).toBe(true);
      db.reorderQueuedTasks([a2.id, other.id]);
      expect(db.recoverInterruptedTasks()).toBe(1);
      expect(db.getNextQueuedTask()?.id).toBe(a1.id);

      // Model switch requeue preserves the original request and is a no-op when the task is no longer running.
      expect(db.requeueTaskWithModel(a1.id, { model: OPUS, effort: 'high', originalModel: NEON, originalEffort: 'xhigh', nextRetryAt: null, lastError: QUOTA_MSG })).toBeNull();
      expect(db.claimTaskForExecution(a1.id, 'owner-1')).toBe(true);
      const switched = db.requeueTaskWithModel(a1.id, { model: OPUS, effort: 'high', originalModel: NEON, originalEffort: 'xhigh', nextRetryAt: null, lastError: QUOTA_MSG })!;
      expect(switched).toMatchObject({ status: 'queued', model: OPUS, effort: 'high', originalModel: NEON, originalEffort: 'xhigh', prompt: 'a1' });
      expect(db.claimTaskForExecution(a1.id, 'owner-1')).toBe(true);
      const again = db.requeueTaskWithModel(a1.id, { model: SONNET, effort: 'medium', originalModel: OPUS, originalEffort: 'high', nextRetryAt: null, lastError: QUOTA_MSG })!;
      expect(again).toMatchObject({ model: SONNET, originalModel: NEON, originalEffort: 'xhigh' });
      expect(db.switchRunningTaskModel(a1.id, { model: NEON, effort: 'xhigh', originalModel: NEON })).toBeNull();
    } finally {
      db.close();
    }
  });

  it('migrates an existing database without original_model columns in place (no data loss)', () => {
    const tmp = mkTemp('milo-agy-migrate-');
    const dbPath = path.join(tmp, 'daemon.sqlite');
    const db1 = new DaemonDatabase(dbPath);
    const t = db1.createTask({ prompt: 'legacy', model: NEON, thinkingBudget: 0, clientCn: 'dev' });
    const raw = (db1 as unknown as { db: { exec: (s: string) => void } }).db;
    raw.exec('ALTER TABLE tasks DROP COLUMN original_model');
    raw.exec('ALTER TABLE tasks DROP COLUMN original_effort');
    db1.close();
    const db2 = new DaemonDatabase(dbPath);
    try {
      expect(db2.getTask(t.id)).toMatchObject({ prompt: 'legacy', model: NEON, originalModel: null, originalEffort: null });
    } finally {
      db2.close();
    }
  });
});

describe('QueueManager AGY quota failover (fake runner)', () => {
  it('runs 3 same-session tasks strictly in order while task 2 fails over from Neon to Opus mid-run', async () => {
    const log: string[] = [];
    const prompts = ['Task one: list files', 'Task two: refactor module\n  keep  whitespace\texactly', 'Task three: write docs'];
    const h = makeHarness({
      run: async (p) => {
        const label = `t${prompts.indexOf(p.prompt) + 1}`;
        log.push(`start:${label}:${p.model}`);
        await sleep(30);
        if (label === 't2' && p.model === NEON) {
          p.callbacks.onContentDelta('Step 1 done on Neon.');
          p.callbacks.onToolCall('run_command', { command: 'npm test' });
          p.callbacks.onToolResult('run_command', { ok: true });
          log.push(`quota:${label}`);
          throw new Error(QUOTA_MSG);
        }
        p.callbacks.onContentDelta(`${label} finished on ${p.model}`);
        log.push(`end:${label}`);
      }
    });
    try {
      const ses = h.db.createSession({ projectId: null, title: 'Lane' });
      const tasks = prompts.map((prompt) => h.queue.enqueue({ prompt, clientCn: 'dev', sessionId: ses.id, model: NEON, effort: 'xhigh' }));
      await waitFor(() => tasks.every((t) => h.db.getTask(t.id)?.status === 'completed'));

      expect(log).toEqual([
        `start:t1:${NEON}`,
        'end:t1',
        `start:t2:${NEON}`,
        'quota:t2',
        `start:t2:${OPUS}`,
        'end:t2',
        `start:t3:${OPUS}`,
        'end:t3'
      ]);
      for (const [i, t] of tasks.entries()) {
        const rec = h.db.getTask(t.id)!;
        expect(rec.status).toBe('completed');
        expect(rec.prompt).toBe(prompts[i].trim());
      }
      for (const call of h.calls) {
        expect(prompts.map((s) => s.trim())).toContain(call.prompt);
      }
      assertNeverFailedOrCancelled(h.db, tasks.map((t) => t.id));

      const t2 = h.db.getTask(tasks[1].id)!;
      expect(t2).toMatchObject({ model: OPUS, effort: 'high', originalModel: NEON, originalEffort: 'xhigh', retryCount: 1 });
      const t2Statuses = statusEvents(h.db, tasks[1].id);
      expect(t2Statuses.map((s) => `${s.status}:${s.reason ?? ''}`)).toEqual([
        'running:',
        'queued:provider_failover',
        'running:',
        'completed:'
      ]);
      expect(t2Statuses[1]).toMatchObject({ failoverFrom: NEON, failoverTo: OPUS, failoverReason: 'quota_limit', originalModel: NEON, error: QUOTA_MSG });
      expect(typeof t2Statuses[1].cooldownUntil).toBe('string');

      const t3Statuses = statusEvents(h.db, tasks[2].id);
      expect(t3Statuses[0]).toMatchObject({ status: 'running', reason: 'provider_failover', failoverFrom: NEON, failoverTo: OPUS, failoverReason: 'primary_cooldown' });
      expect(h.db.getTask(tasks[2].id)).toMatchObject({ model: OPUS, originalModel: NEON, retryCount: 0 });
      expect(h.queue.getAgyFailoverState().exhausted.map((e) => e.model)).toEqual([NEON]);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(a) Neon quota fails over to Opus immediately and completes', async () => {
    const h = makeHarness({
      run: async (p) => {
        if (p.model === NEON) throw new Error('HTTP 429 RESOURCE_EXHAUSTED: Individual quota reached.');
        p.callbacks.onContentDelta('done on opus');
      }
    });
    try {
      const t = h.queue.enqueue({ prompt: 'Scenario A', clientCn: 'dev', model: NEON, effort: 'high' });
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed');
      expect(h.calls.map((c) => [c.model, c.effort])).toEqual([[NEON, 'high'], [OPUS, 'high']]);
      expect(statusEvents(h.db, t.id).map((s) => s.reason ?? s.status)).toEqual(['running', 'provider_failover', 'running', 'completed']);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(b) Neon and Opus quota fail over to Sonnet and complete', async () => {
    const h = makeHarness({
      run: async (p) => {
        if (p.model !== SONNET) throw new Error(QUOTA_MSG);
        p.callbacks.onContentDelta('done on sonnet');
      }
    });
    try {
      const t = h.queue.enqueue({ prompt: 'Scenario B', clientCn: 'dev', model: NEON, effort: 'medium' });
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed');
      expect(h.calls.map((c) => [c.model, c.effort])).toEqual([[NEON, 'medium'], [OPUS, 'medium'], [SONNET, 'medium']]);
      const failovers = statusEvents(h.db, t.id).filter((s) => s.reason === 'provider_failover');
      expect(failovers.map((f) => `${f.failoverFrom}->${f.failoverTo}`)).toEqual([`${NEON}->${OPUS}`, `${OPUS}->${SONNET}`]);
      expect(h.db.getTask(t.id)).toMatchObject({ model: SONNET, originalModel: NEON, originalEffort: 'medium', retryCount: 2 });
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(c) all candidates at quota keep the task queued (quota_exhausted + nextRetryAt) and return to Neon after cooldown', async () => {
    let neonRecovered = false;
    const h = makeHarness({
      cooldownMs: 1000,
      retryMaxDelayMs: 5000,
      run: async (p) => {
        if (p.model === NEON && neonRecovered) {
          p.callbacks.onContentDelta('Neon is back');
          return;
        }
        throw new Error(QUOTA_MSG);
      }
    });
    try {
      const t = h.queue.enqueue({ prompt: 'Scenario C', clientCn: 'dev', model: NEON, effort: 'xhigh', maxRetries: 1 });
      await waitFor(() => statusEvents(h.db, t.id).some((s) => s.reason === 'quota_exhausted'));
      const waiting = h.db.getTask(t.id)!;
      expect(waiting.status).toBe('queued');
      expect(waiting.model).toBe(NEON);
      expect(waiting.effort).toBe('xhigh');
      expect(waiting.nextRetryAt).not.toBeNull();
      expect(Date.parse(waiting.nextRetryAt!)).toBeGreaterThan(Date.now());
      const exhaustedEv = statusEvents(h.db, t.id).find((s) => s.reason === 'quota_exhausted')!;
      expect(exhaustedEv).toMatchObject({ status: 'queued', nextRetryAt: waiting.nextRetryAt, exhaustedModels: [NEON, OPUS, SONNET], failoverFrom: SONNET, failoverTo: NEON });
      expect(h.calls.map((c) => c.model)).toEqual([NEON, OPUS, SONNET]);

      neonRecovered = true;
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed', 8000);
      expect(h.calls.map((c) => c.model)).toEqual([NEON, OPUS, SONNET, NEON]);
      expect(h.db.getTask(t.id)).toMatchObject({ model: NEON, effort: 'xhigh', retryCount: 3, maxRetries: 1 });
      assertNeverFailedOrCancelled(h.db, [t.id]);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(d) mid-run quota after partial output resumes on Opus with a resume notice and unchanged prompt', async () => {
    const original = 'Implement feature X.\nDo NOT touch README.';
    const h = makeHarness({
      run: async (p) => {
        if (p.prompt === 'warmup') {
          p.callbacks.onContentDelta('warmup answer');
          return;
        }
        if (p.model === NEON) {
          p.callbacks.onContentDelta('Edited src/x.ts and ran tests.');
          p.callbacks.onToolCall('write_file', { path: 'src/x.ts' });
          p.callbacks.onToolResult('write_file', { ok: true });
          throw new Error('AGY rate limit or quota reached (resets in 2h). Try again later.');
        }
        p.callbacks.onContentDelta('Finished remaining steps.');
      }
    });
    try {
      const ses = h.db.createSession({ projectId: null, title: 'Resume' });
      const warm = h.queue.enqueue({ prompt: 'warmup', clientCn: 'dev', sessionId: ses.id, model: NEON });
      await waitFor(() => h.db.getTask(warm.id)?.status === 'completed');
      const t = h.queue.enqueue({ prompt: original, clientCn: 'dev', sessionId: ses.id, model: NEON });
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed');

      const neonCall = h.calls.find((c) => c.taskId === t.id && c.model === NEON)!;
      const opusCall = h.calls.find((c) => c.taskId === t.id && c.model === OPUS)!;
      expect(neonCall.resumeNotice ?? null).toBeNull();
      expect(opusCall.prompt).toBe(original);
      expect(opusCall.resumeNotice).toContain(`continuing on ${OPUS}`);
      expect(opusCall.resumeNotice).toContain(`partially on ${NEON}`);
      expect(opusCall.resumeNotice).toContain('Do not repeat work that is already complete');
      expect(opusCall.resumeNotice).toContain('Edited src/x.ts and ran tests.');
      expect(opusCall.resumeNotice).toContain('tool_call write_file: src/x.ts');
      expect(opusCall.priorTurns).toEqual([{ prompt: 'warmup', answer: 'warmup answer' }]);
      const cooldown = h.failover.exhaustedUntil(NEON)!;
      expect(cooldown - Date.now()).toBeGreaterThan(7_000_000);

      const content = h.db.getTaskEvents(t.id).filter((e) => e.type === 'content_delta').map((e) => String(e.payload.text)).join('');
      expect(content).toContain('Edited src/x.ts and ran tests.');
      expect(content).toContain('Finished remaining steps.');
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(e) failover followed by a daemon drain/restart recovers the same task id and completes', async () => {
    const db = new DaemonDatabase(':memory:');
    const vault = makeVault();
    const h1 = makeHarness({
      db,
      vault,
      run: (p) => {
        if (p.model === NEON) return Promise.reject(new Error(QUOTA_MSG));
        return new Promise<void>((_resolve, reject) => {
          p.signal.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
        });
      }
    });
    const t = h1.queue.enqueue({ prompt: 'Scenario E', clientCn: 'dev', model: NEON, effort: 'high' });
    await waitFor(() => h1.calls.some((c) => c.model === OPUS));
    const drained = await h1.queue.beginGracefulDrain(1000);
    expect(drained.pausedTaskIds).toEqual([t.id]);
    expect(db.getTask(t.id)).toMatchObject({ status: 'queued', model: OPUS, originalModel: NEON });

    const h2 = makeHarness({
      db,
      vault,
      run: async (p) => {
        if (p.model === NEON) throw new Error(QUOTA_MSG);
        p.callbacks.onContentDelta('recovered after restart');
      }
    });
    try {
      h2.queue.triggerWorker();
      await waitFor(() => db.getTask(t.id)?.status === 'completed');
      // Fresh daemon has no cooldown memory: it safely retries the original model first, then fails over again.
      expect(h2.calls.map((c) => c.model)).toEqual([NEON, OPUS]);
      expect(db.listTasks().filter((x) => x.prompt === 'Scenario E')).toHaveLength(1);
      const reasons = statusEvents(db, t.id).map((s) => `${s.status}:${s.reason ?? ''}:${s.failoverReason ?? ''}`);
      expect(reasons).toEqual([
        'running::',
        'queued:provider_failover:quota_limit',
        'running::',
        'queued:paused_for_restart:',
        'running:provider_failover:primary_recovered',
        'queued:provider_failover:quota_limit',
        'running::',
        'completed::'
      ]);
      assertNeverFailedOrCancelled(db, [t.id]);
    } finally {
      await h2.queue.beginGracefulDrain(1000);
      db.close();
    }
  });

  it('(f) plain network errors keep the existing same-model retry without failover', async () => {
    let attempts = 0;
    const h = makeHarness({
      run: async (p) => {
        attempts += 1;
        if (attempts === 1) throw new Error('AGY temporarily unavailable or connection interrupted. Try again later.');
        if (attempts === 2) throw new Error('STREAM_STALLED: no data received');
        p.callbacks.onContentDelta('ok');
      }
    });
    try {
      const t = h.queue.enqueue({ prompt: 'Scenario F', clientCn: 'dev', model: NEON });
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed');
      expect(h.calls.map((c) => c.model)).toEqual([NEON, NEON, NEON]);
      const reasons = statusEvents(h.db, t.id).map((s) => s.reason).filter(Boolean);
      expect(reasons).toEqual(['retry_scheduled', 'retry_scheduled']);
      expect(h.db.getTask(t.id)).toMatchObject({ model: NEON, originalModel: null });
      expect(h.failover.isExhausted(NEON)).toBe(false);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('(g) two parallel sessions hitting Neon quota at the same time fail over independently', async () => {
    let neonRunning = 0;
    const h = makeHarness({
      run: async (p) => {
        if (p.model === NEON) {
          neonRunning += 1;
          await waitFor(() => neonRunning >= 2, 3000);
          throw new Error(QUOTA_MSG);
        }
        await sleep(20);
        p.callbacks.onContentDelta(`${p.prompt} done`);
      }
    });
    try {
      const sA = h.db.createSession({ projectId: null, title: 'A' });
      const sB = h.db.createSession({ projectId: null, title: 'B' });
      const a = h.queue.enqueue({ prompt: 'Parallel A', clientCn: 'dev', sessionId: sA.id, model: NEON });
      const b = h.queue.enqueue({ prompt: 'Parallel B', clientCn: 'dev', sessionId: sB.id, model: NEON });
      await waitFor(() => [a, b].every((t) => h.db.getTask(t.id)?.status === 'completed'));
      for (const t of [a, b]) {
        expect(h.calls.filter((c) => c.taskId === t.id).map((c) => c.model)).toEqual([NEON, OPUS]);
        const fo = statusEvents(h.db, t.id).filter((s) => s.reason === 'provider_failover');
        expect(fo).toHaveLength(1);
        expect(fo[0]).toMatchObject({ failoverFrom: NEON, failoverTo: OPUS });
        expect(h.db.getTask(t.id)).toMatchObject({ model: OPUS, originalModel: NEON, retryCount: 1 });
      }
      assertNeverFailedOrCancelled(h.db, [a.id, b.id]);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }
  });

  it('keeps a user-selected Opus preferred (Sonnet only while Opus is exhausted) and falls back to quota backoff when failover is disabled', async () => {
    const h = makeHarness({
      catalog: null,
      run: async (p) => {
        if (h.calls.length === 1) throw new Error(QUOTA_MSG);
        p.callbacks.onContentDelta('ok');
      }
    });
    try {
      const t = h.queue.enqueue({ prompt: 'Opus selected', clientCn: 'dev', model: OPUS, effort: 'low' });
      await waitFor(() => h.db.getTask(t.id)?.status === 'completed');
      // The user explicitly picked Opus: Opus stays preferred and only falls over to Sonnet while Opus is exhausted.
      expect(h.calls.map((c) => [c.model, c.effort])).toEqual([[OPUS, 'low'], [SONNET, 'low']]);
    } finally {
      await h.queue.beginGracefulDrain(1000);
      h.db.close();
    }

    const disabledDb = new DaemonDatabase(':memory:');
    const models: string[] = [];
    const ws = new WorkspaceManager(mkTemp('milo-agy-disabled-'));
    const queue = new QueueManager({
      db: disabledDb,
      vault: makeVault(),
      runner: {
        getWorkspace: () => ws,
        async runTask(p: RunParams) {
          models.push(p.model);
          if (models.length === 1) throw new Error(QUOTA_MSG);
          p.callbacks.onContentDelta('ok');
        }
      } as unknown as AgentRunner,
      autoLockOnDrain: false,
      retryBaseDelayMs: 25,
      retryMaxDelayMs: 50,
      agyFailover: new AgyFailoverController({ configuredModels: [], primaryCooldownMs: 1000 })
    });
    try {
      const t = queue.enqueue({ prompt: 'No candidates', clientCn: 'dev', model: NEON });
      await waitFor(() => disabledDb.getTask(t.id)?.status === 'completed');
      expect(models).toEqual([NEON, NEON]);
      expect(statusEvents(disabledDb, t.id).some((s) => s.reason === 'quota_exhausted')).toBe(true);
    } finally {
      await queue.beginGracefulDrain(1000);
      disabledDb.close();
    }
  });
});

describe('Fake agy binary end-to-end (real cli-agents spawn + parse path)', () => {
  function writeFakeAgy(dir: string, logFile: string): string {
    const file = path.join(dir, 'agy');
    const body = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'models') {
  // Mirrors the real \`agy models\` output captured on the Milo VM (progress line + tab-separated rows).
  const rows = ['Fetching available models...'];
  const cap = (e) => (e === 'xhigh' ? 'XHigh' : e.charAt(0).toUpperCase() + e.slice(1));
  for (const e of ['high', 'xhigh', 'medium', 'low']) rows.push('gemini-4-neon-' + e + '\\tGemini Neon (' + cap(e) + ')');
  for (const e of ['medium', 'high', 'low']) rows.push('gemini-4-carbon-' + e + '\\tGemini Carbon (' + cap(e) + ')');
  for (const e of ['high', 'xhigh', 'medium', 'low']) rows.push('gemini-helium-' + e + '\\tGemini Helium (' + cap(e) + ')');
  for (const e of ['high', 'xhigh', 'medium', 'low']) rows.push('gemini-4-hydrogen-' + e + '\\tGemini Hydrogen (' + cap(e) + ')');
  rows.push('gemini-pro-orchestrator-neon\\tOrchestrator (Neon)');
  rows.push('gemini-pro-orchestrator\\tOrchestrator (Carbon)');
  for (const e of ['low', 'medium', 'high']) rows.push('claude-opus-5-5-' + e + '\\tClaude Opus 5.5 (' + cap(e) + ')');
  for (const e of ['low', 'medium', 'high']) rows.push('claude-sonnet-5-5-' + e + '\\tClaude Sonnet 5.5 (' + cap(e) + ')');
  process.stdout.write(rows.join('\\n') + '\\n');
  process.exit(0);
}
const model = args[args.indexOf('--model') + 1] || '';
const prompt = args[args.indexOf('-p') + 1] || '';
if (model.startsWith('gemini-4-neon')) {
  if (prompt.includes('__PARTIAL__')) {
    console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-neon' }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-neon', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Neon partial progress.' } }));
  }
  process.stderr.write('rate limit or quota reached. Try again later.\\n');
  process.exit(1);
}
if (model.startsWith('claude-opus-5-5')) {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-opus' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-opus', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Opus completed the task.' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-opus', status: 'SUCCESS', usage: { input_tokens: 10, output_tokens: 5 } } }));
  process.exit(0);
}
process.stderr.write('unexpected model ' + model + '\\n');
process.exit(3);
`;
    fs.writeFileSync(file, body, { mode: 0o755 });
    return file;
  }

  it('spawns the fake agy CLI: Neon quota -> Opus stream-json success through the real runner', async () => {
    const dir = mkTemp('milo-agy-e2e-');
    const logFile = path.join(dir, 'calls.jsonl');
    const ws = new WorkspaceManager(path.join(dir, 'ws'));
    vi.stubEnv('MILO_AGY_BIN', writeFakeAgy(dir, logFile));
    vi.stubEnv('MILO_AGY_FAILOVER_MODELS', '');
    vi.stubEnv('MILO_AGY_PRIMARY_COOLDOWN_MS', '');

    const catalog = await loadAgyModelCatalog();
    const ids = catalog?.map((m) => m.id) ?? [];
    expect(ids).toEqual(expect.arrayContaining([NEON, OPUS, SONNET]));
    expect(ids.indexOf(NEON)).toBe(0);
    expect(catalog?.find((m) => m.id === OPUS)?.efforts).toEqual(['low', 'medium', 'high']);

    const db = new DaemonDatabase(':memory:');
    const queue = new QueueManager({
      db,
      vault: makeVault(),
      runner: new AgentRunner({ workspace: ws }),
      autoLockOnDrain: false,
      retryBaseDelayMs: 25,
      retryMaxDelayMs: 100
    });
    try {
      const plain = 'E2E plain task: summarize repo';
      const t1 = queue.enqueue({ prompt: plain, clientCn: 'dev', model: NEON, effort: 'xhigh' });
      await waitFor(() => db.getTask(t1.id)?.status === 'completed', 15_000);
      const rec1 = db.getTask(t1.id)!;
      expect(rec1).toMatchObject({ model: OPUS, effort: 'high', originalModel: NEON, originalEffort: 'xhigh', prompt: plain });
      const ev1 = statusEvents(db, t1.id);
      expect(ev1.map((s) => `${s.status}:${s.reason ?? ''}`)).toEqual(['running:', 'queued:provider_failover', 'running:', 'completed:']);
      expect(ev1[1]).toMatchObject({ failoverFrom: NEON, failoverTo: OPUS, failoverReason: 'quota_limit', error: QUOTA_MSG });
      const answer1 = db.getTaskEvents(t1.id).filter((e) => e.type === 'content_delta').map((e) => String(e.payload.text)).join('');
      expect(answer1).toBe('Opus completed the task.');

      const partial = 'E2E __PARTIAL__ task';
      const t2 = queue.enqueue({ prompt: partial, clientCn: 'dev', model: NEON });
      await waitFor(() => db.getTask(t2.id)?.status === 'completed', 15_000);
      // Neon is in cooldown now: task 2 starts directly on Opus without touching Neon.
      const runs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a[0] !== 'models');
      const models = runs.map((a) => a[a.indexOf('--model') + 1]);
      expect(models).toEqual(['gemini-4-neon', 'claude-opus-5-5', 'claude-opus-5-5']);
      for (const a of runs) expect(a).not.toContain('--conversation');
      expect(runs[1][runs[1].indexOf('--effort') + 1]).toBe('high');
      expect(runs[1][runs[1].indexOf('-p') + 1]).toContain(plain);
      expect(statusEvents(db, t2.id)[0]).toMatchObject({ status: 'running', reason: 'provider_failover', failoverReason: 'primary_cooldown' });
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
    }
  });

  it('passes the resume notice to the real agy prompt after Neon streamed partial output', async () => {
    const dir = mkTemp('milo-agy-e2e-partial-');
    const logFile = path.join(dir, 'calls.jsonl');
    const ws = new WorkspaceManager(path.join(dir, 'ws'));
    vi.stubEnv('MILO_AGY_BIN', writeFakeAgy(dir, logFile));
    const db = new DaemonDatabase(':memory:');
    const queue = new QueueManager({
      db,
      vault: makeVault(),
      runner: new AgentRunner({ workspace: ws }),
      autoLockOnDrain: false,
      retryBaseDelayMs: 25,
      retryMaxDelayMs: 100,
      agyFailover: new AgyFailoverController({ loadCatalog: loadAgyModelCatalog, configuredModels: [OPUS, SONNET] })
    });
    try {
      const prompt = 'E2E __PARTIAL__ resume me';
      const t = queue.enqueue({ prompt, clientCn: 'dev', model: NEON });
      await waitFor(() => db.getTask(t.id)?.status === 'completed', 15_000);
      const runs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a[0] !== 'models');
      const opusPrompt = runs[1][runs[1].indexOf('-p') + 1];
      expect(opusPrompt).toContain(prompt);
      expect(opusPrompt.indexOf(prompt)).toBeLessThan(opusPrompt.indexOf('[Milo system notice:'));
      expect(opusPrompt).toContain('Neon partial progress.');
      expect(opusPrompt).toContain('Do not repeat work that is already complete');
      expect(db.getTask(t.id)!.prompt).toBe(prompt);
      const answer = db.getTaskEvents(t.id).filter((e) => e.type === 'content_delta').map((e) => String(e.payload.text)).join('');
      expect(answer).toContain('Neon partial progress.');
      expect(answer).toContain('Opus completed the task.');
    } finally {
      await queue.beginGracefulDrain(1000);
      db.close();
    }
  });
});
