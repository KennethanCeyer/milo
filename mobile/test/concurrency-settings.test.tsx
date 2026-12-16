import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ConcurrencySettings, DaemonApiClient, DaemonStatusResponse } from '../src/api/client';
import { SettingsSheet } from '../src/components/SettingsSheet';

function makeSelection() {
  return {
    model: 'gemini-4-neon',
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
    current: { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'gemini', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    efforts: ['low', 'medium', 'high'],
    effort: 'high',
    loading: false,
    stale: [],
    select: vi.fn(),
    changeEffort: vi.fn(),
    refresh: vi.fn(async () => {}),
    reuse: vi.fn()
  } as unknown as Parameters<typeof SettingsSheet>[0]['selection'];
}

describe('SettingsSheet parallel session concurrency controls', () => {
  it('displays active/max parallel sessions and updates max limit and parallel Codex setting', async () => {
    let currentConcurrency: ConcurrencySettings = {
      maxConcurrentSessions: 6,
      allowConcurrentCodex: true,
      activeSessions: 2,
      min: 1,
      max: 16
    };

    const api = {
      pushInfo: vi.fn(async () => ({ publicKey: '', subscribed: false })),
      updateConcurrencySettings: vi.fn(async (patch: { maxConcurrentSessions?: number; allowConcurrentCodex?: boolean }) => {
        currentConcurrency = {
          ...currentConcurrency,
          ...(patch.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: patch.maxConcurrentSessions } : {}),
          ...(patch.allowConcurrentCodex !== undefined ? { allowConcurrentCodex: patch.allowConcurrentCodex } : {})
        };
        return { concurrency: currentConcurrency };
      })
    } as unknown as DaemonApiClient;

    const status: DaemonStatusResponse = {
      status: 'ok',
      startedAt: '2026-01-01T00:00:00Z',
      client: { cn: 'iphone', fingerprint: 'a'.repeat(64) },
      vault: { unlocked: true, unlockedBy: 'iphone', unlockedAt: '2026-01-01T00:00:00Z', authorizedClients: 1, codexConfigured: true },
      concurrency: currentConcurrency,
      activeTaskId: 'tsk_1',
      activeTaskIds: ['tsk_1', 'tsk_2']
    };

    const onConcurrencyChange = vi.fn();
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
        selection={makeSelection()}
        themePref="dark"
        onSaveUnlockKey={vi.fn(async () => {})}
        onLockVault={vi.fn(async () => {})}
        onChangeModel={vi.fn()}
        onChangeTheme={vi.fn()}
        onConcurrencyChange={onConcurrencyChange}
        onToast={onToast}
      />
    );

    expect(screen.getByTestId('concurrency-active-pill').textContent).toContain('2 / 6 active');
    expect(screen.getByTestId('concurrency-value').textContent).toBe('6');

    fireEvent.click(screen.getByTestId('concurrency-inc-btn'));
    await waitFor(() => {
      expect(api.updateConcurrencySettings).toHaveBeenCalledWith({ maxConcurrentSessions: 7 });
      expect(onConcurrencyChange).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentSessions: 7 }));
    });

    fireEvent.click(screen.getByTestId('concurrency-preset-10'));
    await waitFor(() => {
      expect(api.updateConcurrencySettings).toHaveBeenCalledWith({ maxConcurrentSessions: 10 });
    });

    fireEvent.click(screen.getByTestId('concurrency-codex-toggle'));
    await waitFor(() => {
      expect(api.updateConcurrencySettings).toHaveBeenCalledWith({ allowConcurrentCodex: false });
      expect(onToast).toHaveBeenCalledWith('Codex serialized to 1 session');
    });

    fireEvent.click(screen.getByTestId('concurrency-dec-btn'));
    await waitFor(() => {
      expect(api.updateConcurrencySettings).toHaveBeenCalledWith({ maxConcurrentSessions: 5 });
    });

    // Failure branch displays toast message
    (api.updateConcurrencySettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Limit locked'));
    fireEvent.click(screen.getByTestId('concurrency-preset-16'));
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('Limit locked');
    });
  });
});
