import { useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import { getMiloNative } from './nativeBridge';

export function hapticSupport() {
  if (getMiloNative() || Capacitor.isNativePlatform()) return 'native';
  if (typeof navigator.vibrate === 'function') return 'vibration';
  // WebKit only supplies a system tick for a directly operated switch.
  if ('switch' in HTMLInputElement.prototype && navigator.maxTouchPoints > 0) return 'switch';
  return 'none';
}

const listeners = new Set<() => void>();
const enabled = () => localStorage.getItem('milo_haptics') !== 'off';
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useHaptics() {
  return useSyncExternalStore(subscribe, enabled);
}

export function setHaptics(value: boolean) {
  localStorage.setItem('milo_haptics', value ? 'on' : 'off');
  listeners.forEach(listener => listener());
}

export function setSwitch(input: HTMLInputElement | null) {
  input?.setAttribute('switch', '');
}

// Keep one selection generator prepared across a drag,
// including any stream ticks interleaved with the user's input.
let selecting = false;
export function beginSelection() {
  const nativeBridge = getMiloNative();
  if ((!nativeBridge && !Capacitor.isNativePlatform()) || !enabled() || document.hidden || selecting) return;
  selecting = true;
  if (nativeBridge) {
    nativeBridge.selectionStart();
    return;
  }
  void Haptics.selectionStart().catch(() => { selecting = false; });
}

export function endSelection() {
  if (!selecting) return;
  selecting = false;
  const nativeBridge = getMiloNative();
  if (nativeBridge) {
    nativeBridge.selectionEnd();
    return;
  }
  void Haptics.selectionEnd().catch(() => {});
}

export function pulse(kind: 'step' | 'start' | 'text' | 'complete' | 'error') {
  if (document.hidden || !enabled()) return;
  const nativeBridge = getMiloNative();
  if (nativeBridge) {
    if (selecting && (kind === 'step' || kind === 'text')) {
      if (kind === 'step') nativeBridge.selectionChanged();
      return;
    }
    nativeBridge.haptic(kind);
    return;
  }
  if (Capacitor.isNativePlatform()) {
    if (selecting && (kind === 'step' || kind === 'text')) {
      if (kind === 'step') void Haptics.selectionChanged().catch(() => {});
      return;
    }
    const action = kind === 'text' || kind === 'step'
      ? Haptics.selectionStart().then(() => Haptics.selectionChanged()).finally(() => Haptics.selectionEnd())
      : Haptics.impact({ style: kind === 'complete' || kind === 'error' ? ImpactStyle.Medium : ImpactStyle.Light });
    void action.catch(() => {});
  } else {
    navigator.vibrate?.({ text: 4, step: 7, start: 10, complete: 18, error: 26 }[kind]);
  }
}

export function streamFeedback() {
  let current = '';
  let lastPulse = 0;
  let finished = '';
  let seq = -1;
  return (id: string, event: { type: string; seq: number; payload: Record<string, unknown> }) => {
    if (finished === id) return;
    if (event.type === 'status' && (event.payload.status === 'completed' || event.payload.status === 'failed')) {
      finished = id;
      pulse(event.payload.status === 'failed' ? 'error' : 'complete');
    } else if (event.type === 'content_delta' && event.payload.text) {
      const first = current !== id;
      if (!first && event.seq <= seq) return;
      current = id;
      seq = event.seq;
      const now = performance.now();
      if (first || now - lastPulse >= 200) {
        lastPulse = now;
        pulse(first ? 'start' : 'text');
      }
    }
  };
}
