import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PushSettings } from '../src/components/PushSettings';
import type { DaemonApiClient } from '../src/api/client';
import { beginSelection, endSelection, hapticSupport, pulse } from '../src/utils/haptics';
import {
  isMiloNative,
  nativeNotifyCompletion,
  nativeOpenProfileImporter,
  nativeSetTheme,
  nativeSyncTasks,
  type MiloNativeBridge,
  type NativeNotificationStatus
} from '../src/utils/nativeBridge';

function installMockNative(initial: Partial<NativeNotificationStatus> = {}) {
  let state: NativeNotificationStatus = {
    supported: true,
    permission: 'prompt',
    enabled: false,
    mode: 'native-local',
    ...initial
  };
  const bridge: MiloNativeBridge = {
    isNative: true,
    platform: 'ios',
    version: '1.0.0',
    haptic: vi.fn(),
    selectionStart: vi.fn(),
    selectionChanged: vi.fn(),
    selectionEnd: vi.fn(),
    setTheme: vi.fn(),
    syncTasks: vi.fn(),
    openProfileImporter: vi.fn(),
    reloadFresh: vi.fn(),
    notifications: {
      getStatus: vi.fn(async () => ({ ...state })),
      enable: vi.fn(async () => {
        state = { ...state, permission: 'granted', enabled: true };
        return { ...state };
      }),
      disable: vi.fn(async () => {
        state = { ...state, enabled: false };
        return { ...state };
      }),
      notify: vi.fn()
    }
  };
  window.MiloNative = bridge;
  return bridge;
}

afterEach(() => {
  cleanup();
  endSelection();
  localStorage.removeItem('milo_haptics');
  delete window.MiloNative;
});

describe('MiloNative bridge integration', () => {
  it('routes haptics, selection drag, theme, and task sync directly to window.MiloNative', () => {
    expect(isMiloNative()).toBe(false);
    const bridge = installMockNative();
    expect(isMiloNative()).toBe(true);
    expect(hapticSupport()).toBe('native');

    pulse('complete');
    pulse('error');
    expect(bridge.haptic).toHaveBeenNthCalledWith(1, 'complete');
    expect(bridge.haptic).toHaveBeenNthCalledWith(2, 'error');

    beginSelection();
    pulse('step');
    pulse('text');
    endSelection();
    expect(bridge.selectionStart).toHaveBeenCalledTimes(1);
    expect(bridge.selectionChanged).toHaveBeenCalledTimes(1);
    expect(bridge.selectionEnd).toHaveBeenCalledTimes(1);

    nativeSetTheme('dark');
    nativeSyncTasks({ pendingCount: 1, terminalIds: ['t1'], activeSessionId: 'ses_1' });
    nativeNotifyCompletion({ taskId: 't2', sessionId: 'ses_1', status: 'completed' });
    nativeOpenProfileImporter();

    expect(bridge.setTheme).toHaveBeenCalledWith('dark');
    expect(bridge.syncTasks).toHaveBeenCalledWith({ pendingCount: 1, terminalIds: ['t1'], activeSessionId: 'ses_1' });
    expect(bridge.notifications.notify).toHaveBeenCalledWith({ taskId: 't2', sessionId: 'ses_1', status: 'completed' });
    expect(bridge.openProfileImporter).toHaveBeenCalledTimes(1);
  });

  it('manages native iOS completion alerts in PushSettings without Web Push APIs', async () => {
    const bridge = installMockNative({ permission: 'prompt', enabled: false });
    const fakeApi = {
      pushInfo: vi.fn(),
      setPush: vi.fn()
    } as unknown as DaemonApiClient;

    render(<PushSettings api={fakeApi} />);

    const btn = await screen.findByRole('button', { name: /Enable/i });
    await waitFor(() => expect(btn).not.toBeDisabled());
    expect(fakeApi.pushInfo).not.toHaveBeenCalled();

    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByRole('button', { name: /Turn off/i })).toBeInTheDocument());
    expect(bridge.notifications.enable).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Turn off/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Enable/i })).toBeInTheDocument());
    expect(bridge.notifications.disable).toHaveBeenCalledTimes(1);
  });
});
