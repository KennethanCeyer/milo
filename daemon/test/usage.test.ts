import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonDatabase } from '../src/db/database.js';
import { createEncryptedVault, RuntimeKeyVault } from '../src/crypto/vault.js';
import { WorkspaceManager } from '../src/files/workspace.js';
import { AgentRunner, type ModelProvider, type StreamChunk } from '../src/agent/runner.js';
import { QueueManager } from '../src/queue/manager.js';
import { DaemonServer } from '../src/server.js';
import {
  buildUsageSummary,
  estimateTokenCostUsd,
  normalizeUsageMetadata,
  normalizeUsageRange,
  normalizeUsageSource,
  rangeSinceIso,
  resolveModelPricing
} from '../src/agent/usage.js';

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Token usage pricing, normalization, and aggregation helpers', () => {
  it('resolves pricing across Gemini and Codex tiers and estimates cost with cached & thinking tokens', () => {
    expect(resolveModelPricing('gemini-3.5-flash-lite-preview').inputPer1M).toBe(0.1);
    expect(resolveModelPricing('gemini-3.8-flash').inputPer1M).toBe(0.3);
    expect(resolveModelPricing('gemini-4-argon').inputPer1M).toBe(0.3);
    expect(resolveModelPricing('gemini-4-carbon').inputPer1M).toBe(1.25);
    expect(resolveModelPricing('gemini-4-neon').inputPer1M).toBe(2.0);
    expect(resolveModelPricing('gemini-2.5-pro').outputPer1M).toBe(12.0);
    expect(resolveModelPricing('codex:gpt-5-mini').inputPer1M).toBe(0.25);
    expect(resolveModelPricing('codex:gpt-5.3-codex').inputPer1M).toBe(2.0);
    expect(resolveModelPricing('custom-unknown-model').tier).toBe('Standard API');

    // 1M input (200k cached), 500k output, 100k thinking on gemini-4-neon:
    // billableIn = 800k * $2/1M = $1.60; cached = 200k * $0.50/1M = $0.10; out+thought = 600k * $12/1M = $7.20 => $8.90
    const usd = estimateTokenCostUsd('gemini-4-neon', {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      thoughtTokens: 100_000,
      cachedTokens: 200_000,
      totalTokens: 1_600_000
    });
    expect(usd).toBeCloseTo(8.9, 6);
  });

  it('normalizes Gemini usageMetadata and Codex tokenUsage payloads safely', () => {
    expect(normalizeUsageMetadata(null)).toBeNull();
    expect(normalizeUsageMetadata('bad')).toBeNull();
    expect(normalizeUsageMetadata({ promptTokenCount: 0, candidatesTokenCount: 0 })).toBeNull();

    expect(
      normalizeUsageMetadata({
        promptTokenCount: 1200,
        candidatesTokenCount: 400,
        thoughtsTokenCount: 300,
        cachedContentTokenCount: 500,
        totalTokenCount: 1900
      })
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 400,
      thoughtTokens: 300,
      cachedTokens: 500,
      totalTokens: 1900
    });

    // Snake_case & Codex keys + clamping cachedTokens > inputTokens
    expect(
      normalizeUsageMetadata({
        input_tokens: '100',
        output_tokens: '50',
        reasoning_output_tokens: 25,
        cached_input_tokens: 500
      })
    ).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      thoughtTokens: 25,
      cachedTokens: 100,
      totalTokens: 175
    });

    expect(normalizeUsageRange('24h')).toBe('24h');
    expect(normalizeUsageRange('1d')).toBe('24h');
    expect(normalizeUsageRange('7d')).toBe('7d');
    expect(normalizeUsageRange('all')).toBe('all');
    expect(normalizeUsageRange('unknown')).toBe('30d');
    expect(normalizeUsageRange(undefined)).toBe('30d');

    expect(normalizeUsageSource('api_key')).toBe('api_key');
    expect(normalizeUsageSource('oauth')).toBe('oauth');
    expect(normalizeUsageSource('other')).toBe('all');

    const now = Date.parse('2026-05-10T12:00:00.000Z');
    expect(rangeSinceIso('all', now)).toBeUndefined();
    expect(rangeSinceIso('24h', now)).toBe('2026-05-09T12:00:00.000Z');
    expect(rangeSinceIso('7d', now)).toBe('2026-05-03T12:00:00.000Z');
    expect(rangeSinceIso('30d', now)).toBe('2026-04-10T12:00:00.000Z');
  });

  it('builds complete summary breakdowns by model, project, and session with accurate shares', () => {
    const empty = buildUsageSummary([], {
      range: '30d',
      source: 'all',
      apiKeyConfigured: false,
      codexConfigured: false
    });
    expect(empty.totals.totalTokens).toBe(0);
    expect(empty.billingNote).toContain('Configure an API key');

    const summary = buildUsageSummary(
      [
        {
          id: 1,
          taskId: 'tsk_1',
          sessionId: 'ses_1',
          projectId: 'prj_1',
          projectName: 'Milo',
          sessionTitle: 'UI Polish',
          provider: 'gemini',
          authSource: 'api_key',
          model: 'gemini-4-neon',
          inputTokens: 6000,
          outputTokens: 2000,
          thoughtTokens: 1000,
          cachedTokens: 1000,
          totalTokens: 9000,
          estimatedCostUsd: 0.0465,
          createdAt: '2026-05-10T10:00:00.000Z'
        },
        {
          id: 2,
          taskId: 'tsk_2',
          sessionId: 'ses_1',
          projectId: 'prj_1',
          projectName: 'Milo',
          sessionTitle: 'UI Polish',
          provider: 'gemini',
          authSource: 'api_key',
          model: 'gemini-4-neon',
          inputTokens: 1000,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: 1000,
          estimatedCostUsd: 0.002,
          createdAt: '2026-05-10T11:00:00.000Z'
        },
        {
          id: 3,
          taskId: null,
          sessionId: null,
          projectId: null,
          projectName: 'General',
          sessionTitle: 'Quick Chat',
          provider: 'codex',
          authSource: 'oauth',
          model: 'codex:gpt-5.3-codex',
          inputTokens: 8000,
          outputTokens: 2000,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: 10000,
          estimatedCostUsd: 0.032,
          createdAt: '2026-05-10T09:00:00.000Z'
        }
      ],
      {
        range: '30d',
        source: 'all',
        apiKeyConfigured: true,
        codexConfigured: true
      }
    );

    expect(summary.totals.requests).toBe(3);
    expect(summary.totals.totalTokens).toBe(20000);
    expect(summary.totals.apiKeyTokens).toBe(10000);
    expect(summary.totals.oauthTokens).toBe(10000);
    expect(summary.totals.apiKeyCostUsd).toBeCloseTo(0.0485, 6);
    expect(summary.totals.estimatedCostUsd).toBeCloseTo(0.0805, 6);
    expect(summary.byModel).toHaveLength(2);
    expect(summary.byModel[0].tokenSharePct).toBe(50);
    expect(summary.byModel[1].tokenSharePct).toBe(50);
    expect(summary.byProject).toHaveLength(2);
    expect(summary.bySession).toHaveLength(2);
    expect(summary.byModel.find((m) => m.key === 'gemini-4-neon')?.lastUsedAt).toBe('2026-05-10T11:00:00.000Z');
  });
});

describe('End-to-end token usage persistence and GET /api/usage endpoint', () => {
  it('captures live provider usage chunks, persists in SQLite, preserves history on delete, and serves /api/usage', async () => {
    const tmp = mkTmp('milo-usage-e2e-');
    const wsDir = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(wsDir, 'repos/milo'), { recursive: true });
    const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
    const fp = crypto.createHash('sha256').update('usage-tester').digest('hex');
    const { vault: vaultData, clientUnlockKeys } = createEncryptedVault('AIzaSyFakeTestGeminiKey', [
      { label: 'usage-tester', fingerprint: fp }
    ]);
    const vault = new RuntimeKeyVault(vaultData);
    vault.unlock(fp, clientUnlockKeys['usage-tester']);

    const mockProvider: ModelProvider = {
      async *streamTurn(): AsyncIterable<StreamChunk> {
        yield { kind: 'thought', text: 'Checking metrics...' };
        yield { kind: 'text', text: 'Done!' };
        yield {
          kind: 'usage',
          usage: {
            inputTokens: 25000,
            outputTokens: 5000,
            thoughtTokens: 2000,
            cachedTokens: 5000,
            totalTokens: 32000
          }
        };
      }
    };

    const workspace = new WorkspaceManager(wsDir);
    const runner = new AgentRunner({ workspace, provider: mockProvider });
    const queue = new QueueManager({ db, vault, runner, autoLockOnDrain: false });

    const usageEvents: Array<Record<string, unknown>> = [];
    queue.on('stream', (ev: { event: string; data: Record<string, unknown> }) => {
      if (ev.event === 'usage_updated') usageEvents.push(ev.data);
    });

    const prj = db.createProject({ name: 'Milo', directory: 'repos/milo' });
    const ses = db.createSession({ projectId: prj.id, title: 'Analytics Work' });
    queue.enqueue({ prompt: 'Measure usage', clientCn: 'usage-tester', sessionId: ses.id, model: 'gemini-4-neon' });
    await queue.waitForIdle();

    expect(usageEvents.length).toBe(1);
    expect(usageEvents[0].totalTokens).toBe(32000);

    // Also record a second OAuth record directly to test source filtering
    db.recordTokenUsage({
      projectId: null,
      projectName: 'General',
      sessionTitle: 'Quick Codex Check',
      provider: 'codex',
      authSource: 'oauth',
      model: 'codex:gpt-5.3-codex',
      inputTokens: 10000,
      outputTokens: 2000,
      totalTokens: 12000,
      estimatedCostUsd: 0.036
    });

    const server = new DaemonServer({
      db,
      vault,
      workspace,
      queue,
      trustedProxySecret: 'proxy-sec'
    });
    const { port } = await server.listen(0, '127.0.0.1');
    const headers = {
      'x-proxy-secret': 'proxy-sec',
      'x-client-cert-verify': 'SUCCESS',
      'x-client-cert-fingerprint': fp,
      'x-client-cert-cn': 'usage-tester',
      'x-client-unlock-key': clientUnlockKeys['usage-tester']
    };

    try {
      const allRes = await fetch(`http://127.0.0.1:${port}/api/usage?range=30d&source=all`, { headers });
      expect(allRes.status).toBe(200);
      const allBody = (await allRes.json()) as {
        totals: { requests: number; totalTokens: number; apiKeyTokens: number; oauthTokens: number };
        byModel: Array<{ key: string; totalTokens: number }>;
        byProject: Array<{ label: string }>;
        bySession: Array<{ label: string }>;
      };
      expect(allBody.totals.requests).toBe(2);
      expect(allBody.totals.totalTokens).toBe(44000);
      expect(allBody.totals.apiKeyTokens).toBe(32000);
      expect(allBody.totals.oauthTokens).toBe(12000);
      expect(allBody.byModel[0].key).toBe('gemini-4-neon');
      expect(allBody.byProject.map((p) => p.label)).toEqual(['Milo', 'General']);

      const apiOnlyRes = await fetch(`http://127.0.0.1:${port}/api/usage?range=7d&source=api_key`, { headers });
      expect(apiOnlyRes.status).toBe(200);
      const apiOnly = (await apiOnlyRes.json()) as { totals: { requests: number; totalTokens: number } };
      expect(apiOnly.totals.requests).toBe(1);
      expect(apiOnly.totals.totalTokens).toBe(32000);

      // Deleting project preserves historical usage totals and project snapshot name!
      db.deleteProject(prj.id);
      const afterDeleteRes = await fetch(`http://127.0.0.1:${port}/api/usage?range=all`, { headers });
      const afterDelete = (await afterDeleteRes.json()) as {
        totals: { requests: number; totalTokens: number };
        byProject: Array<{ label: string }>;
      };
      expect(afterDelete.totals.requests).toBe(2);
      expect(afterDelete.totals.totalTokens).toBe(44000);
      expect(afterDelete.byProject.some((p) => p.label === 'Milo')).toBe(true);
    } finally {
      await server.close();
      db.close();
    }
  });
});
