export interface NativeNotificationStatus {
  supported: boolean;
  permission: 'granted' | 'denied' | 'prompt';
  enabled: boolean;
  mode: 'native-local' | 'apns';
}

export type NativeHapticKind =
  | 'step'
  | 'start'
  | 'text'
  | 'complete'
  | 'error'
  | 'warning'
  | 'light'
  | 'medium'
  | 'heavy';

export interface MiloNativeBridge {
  readonly isNative: true;
  readonly platform: 'ios';
  readonly version: string;
  haptic(kind: NativeHapticKind): void;
  selectionStart(): void;
  selectionChanged(): void;
  selectionEnd(): void;
  setTheme(theme: 'light' | 'dark'): void;
  syncTasks(state: {
    pendingCount: number;
    terminalIds: string[];
    activeSessionId: string | null;
  }): void;
  openProfileImporter(): void;
  reloadFresh(): void;
  notifications: {
    getStatus(): Promise<NativeNotificationStatus>;
    enable(): Promise<NativeNotificationStatus>;
    disable(): Promise<NativeNotificationStatus>;
    notify(payload: {
      taskId: string;
      sessionId?: string | null;
      status: 'completed' | 'failed';
      title?: string;
      body?: string;
    }): void;
  };
}

declare global {
  interface Window {
    MiloNative?: MiloNativeBridge;
  }
}

export function getMiloNative(): MiloNativeBridge | null {
  if (typeof window === 'undefined') return null;
  return window.MiloNative?.isNative ? window.MiloNative : null;
}

export function isMiloNative(): boolean {
  return getMiloNative() !== null;
}

export function nativeSetTheme(theme: 'light' | 'dark'): void {
  getMiloNative()?.setTheme(theme);
}

export function nativeSyncTasks(state: {
  pendingCount: number;
  terminalIds: string[];
  activeSessionId: string | null;
}): void {
  getMiloNative()?.syncTasks(state);
}

export function nativeNotifyCompletion(payload: {
  taskId: string;
  sessionId?: string | null;
  status: 'completed' | 'failed';
  title?: string;
  body?: string;
}): void {
  getMiloNative()?.notifications.notify(payload);
}

export function nativeOpenProfileImporter(): void {
  getMiloNative()?.openProfileImporter();
}
