import { expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { beginSelection, endSelection, pulse, streamFeedback } from '../src/utils/haptics';

const selection = vi.hoisted(() => ({
  selectionStart: vi.fn(async () => {}),
  selectionChanged: vi.fn(async () => {}),
  selectionEnd: vi.fn(async () => {})
}));
vi.mock('@capacitor/haptics', () => ({ Haptics: selection }));

it('keeps one native generator prepared while sliding, even as text arrives', () => {
  const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  try {
    beginSelection();
    pulse('step');
    pulse('text');
    pulse('step');
    expect(selection.selectionStart).toHaveBeenCalledTimes(1);
    expect(selection.selectionChanged).toHaveBeenCalledTimes(2);
    expect(selection.selectionEnd).not.toHaveBeenCalled();
    endSelection();
    endSelection();
    expect(selection.selectionEnd).toHaveBeenCalledTimes(1);
  } finally {
    endSelection();
    native.mockRestore();
  }
});

it('paces live text pulses and signals completion only once', () => {
  const vibrate = vi.fn();
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
  const timer = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    const receive = streamFeedback();
    const delta = (seq: number) => receive('task', { type: 'content_delta', seq, payload: { text: 'Hello' } });
    delta(1);
    timer.mockReturnValue(15);
    delta(2);
    timer.mockReturnValue(210);
    delta(2);
    delta(3);
    const done = { type: 'status', seq: 4, payload: { status: 'completed' } };
    receive('task', done);
    receive('task', done);
    expect(vibrate.mock.calls).toEqual([[10], [4], [18]]);
    localStorage.setItem('milo_haptics', 'off');
    receive('next', done);
    expect(vibrate).toHaveBeenCalledTimes(3);
  } finally {
    timer.mockRestore();
    localStorage.removeItem('milo_haptics');
    Reflect.deleteProperty(navigator, 'vibrate');
  }
});
