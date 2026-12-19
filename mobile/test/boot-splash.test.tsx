import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { DaemonApiClient } from '../src/api/client';
import {
  dismissBootSplash,
  prefersReducedMotion,
  SPLASH_ELEMENT_ID,
  SPLASH_FADE_MS,
  SPLASH_HIDING_CLASS,
  waitForStylesheets
} from '../src/utils/bootSplash';

function createSplashElement(id = SPLASH_ELEMENT_ID): HTMLDivElement {
  const el = document.createElement('div');
  el.id = id;
  el.className = 'milo-boot-splash';
  el.setAttribute('role', 'status');
  document.body.appendChild(el);
  return el;
}

function stubMatchMedia(reduced: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: reduced && query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false
      }) as MediaQueryList
  );
}

afterEach(() => {
  cleanup();
  document.getElementById(SPLASH_ELEMENT_ID)?.remove();
  for (const link of Array.from(document.querySelectorAll('link[data-test-splash="1"]'))) {
    link.remove();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Web/PWA Boot Splash (#milo-splash)', () => {
  it('places #milo-splash outside #root as a sibling overlay and aligns dark background color across HTML, manifest, and tokens.css', () => {
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
    const manifestRaw = fs.readFileSync(path.resolve(__dirname, '../public/manifest.webmanifest'), 'utf8');
    const tokensCss = fs.readFileSync(path.resolve(__dirname, '../src/design-system/tokens.css'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as { background_color: string; theme_color: string };

    // #root must be empty and #milo-splash must be a sibling outside #root
    expect(indexHtml).toMatch(/<div id="root"><\/div>\s*<div id="milo-splash"/);
    expect(indexHtml).toContain('transition: opacity 180ms ease-out');
    expect(indexHtml).toContain('#milo-splash.is-hiding');
    expect(indexHtml).toContain('@media (prefers-reduced-motion: reduce)');
    expect(indexHtml).not.toMatch(/box-shadow|drop-shadow/i);

    // Exact dark background color match with tokens.css --bg-canvas
    const darkCanvasMatch = /\[data-theme='dark'\][\s\S]*?--bg-canvas:\s*(#[0-9a-fA-F]{6})/.exec(tokensCss);
    expect(darkCanvasMatch).not.toBeNull();
    const darkCanvas = darkCanvasMatch![1].toUpperCase();

    expect(manifest.background_color.toUpperCase()).toBe(darkCanvas);
    expect(manifest.theme_color.toUpperCase()).toBe(darkCanvas);
    expect(indexHtml.toUpperCase()).toContain(`CONTENT="${darkCanvas}" MEDIA="(PREFERS-COLOR-SCHEME: DARK)"`);
    expect(indexHtml.toUpperCase()).toContain(`BACKGROUND: ${darkCanvas}`);
  });

  it('waits for pending stylesheet load + requestAnimationFrame, then fades out for 180ms and removes #milo-splash from DOM', async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);

    let rafCallback: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallback = cb;
      return 1;
    });

    const splash = createSplashElement();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/assets/index.css';
    link.setAttribute('data-test-splash', '1');
    Object.defineProperty(link, 'sheet', { value: null, configurable: true });
    document.head.appendChild(link);

    const promise = dismissBootSplash({ stylesheetTimeoutMs: 2500 });

    // Still waiting for stylesheet load
    await Promise.resolve();
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(false);
    expect(rafCallback).toBeNull();

    // Stylesheet loads -> schedules rAF
    link.dispatchEvent(new Event('load'));
    await Promise.resolve();
    await Promise.resolve();
    expect(rafCallback).not.toBeNull();
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(false);

    // Paint frame fires -> enters 180ms fade-out
    rafCallback!(16);
    await Promise.resolve();
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(true);
    expect(splash.getAttribute('aria-hidden')).toBe('true');
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBe(splash);

    // At 179ms still fading
    await vi.advanceTimersByTimeAsync(SPLASH_FADE_MS - 1);
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBe(splash);

    // At 180ms removed cleanly from DOM
    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toBe(true);
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBeNull();
  });

  it('falls back after stylesheet safety timeout if a stylesheet never settles', async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(16);
      return 1;
    });

    const splash = createSplashElement();
    const stalledLink = document.createElement('link');
    stalledLink.rel = 'stylesheet';
    stalledLink.href = '/assets/stalled.css';
    stalledLink.setAttribute('data-test-splash', '1');
    Object.defineProperty(stalledLink, 'sheet', { value: null, configurable: true });
    document.head.appendChild(stalledLink);

    const promise = dismissBootSplash({ stylesheetTimeoutMs: 600 });

    await vi.advanceTimersByTimeAsync(599);
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(false);

    // Timeout triggers -> fade-out begins
    await vi.advanceTimersByTimeAsync(1);
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(true);

    // Complete 180ms fade-out
    await vi.advanceTimersByTimeAsync(SPLASH_FADE_MS);
    expect(await promise).toBe(true);
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBeNull();
  });

  it('respects prefers-reduced-motion by removing #milo-splash immediately after rAF without 180ms delay', async () => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(16);
      return 1;
    });

    expect(prefersReducedMotion(window)).toBe(true);
    const splash = createSplashElement();

    const result = await dismissBootSplash({ stylesheetTimeoutMs: 500 });
    expect(result).toBe(true);
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(false);
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBeNull();
  });

  it('handles transitionend early completion, stylesheet error, already-loaded links, and duplicate/missing calls safely', async () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(16);
      return 1;
    });

    // Missing splash returns false immediately
    expect(await dismissBootSplash()).toBe(false);

    // Already-loaded and disabled stylesheets resolve waitForStylesheets immediately
    const loadedLink = document.createElement('link');
    loadedLink.rel = 'stylesheet';
    loadedLink.setAttribute('data-test-splash', '1');
    Object.defineProperty(loadedLink, 'sheet', { value: {}, configurable: true });
    document.head.appendChild(loadedLink);

    const disabledLink = document.createElement('link');
    disabledLink.rel = 'stylesheet';
    disabledLink.setAttribute('disabled', '');
    disabledLink.setAttribute('data-test-splash', '1');
    document.head.appendChild(disabledLink);

    await waitForStylesheets(document, 100);

    // Stylesheet error still unblocks dismissal + duplicate call is ignored
    const brokenLink = document.createElement('link');
    brokenLink.rel = 'stylesheet';
    brokenLink.setAttribute('data-test-splash', '1');
    Object.defineProperty(brokenLink, 'sheet', { value: null, configurable: true });
    document.head.appendChild(brokenLink);

    const splash = createSplashElement();
    const first = dismissBootSplash({ stylesheetTimeoutMs: 1000 });
    const duplicate = dismissBootSplash({ stylesheetTimeoutMs: 1000 });
    expect(await duplicate).toBe(false);

    brokenLink.dispatchEvent(new Event('error'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(splash.classList.contains(SPLASH_HIDING_CLASS)).toBe(true);

    // Opacity transitionend removes element before fallback timer expires
    const ev = new Event('transitionend');
    Object.defineProperty(ev, 'propertyName', { value: 'opacity' });
    splash.dispatchEvent(ev);
    expect(await first).toBe(true);
    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBeNull();
  });

  it('automatically dismisses #milo-splash when React <App /> mounts', async () => {
    stubMatchMedia(true);
    const splash = createSplashElement();

    const api = new DaemonApiClient({ baseUrl: 'https://milo.test', unlockKey: 'k1' });
    vi.spyOn(api, 'getStatus').mockResolvedValue({
      status: 'ok',
      startedAt: '2026-12-19T00:00:00.000Z',
      client: { cn: 'phone', fingerprint: 'fp1' },
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1, codexConfigured: false },
      activeTaskId: null
    });
    vi.spyOn(api, 'getModels').mockResolvedValue({ models: [], stale: [] });
    vi.spyOn(api, 'listSessions').mockResolvedValue({ projects: [], sessions: [] });
    vi.spyOn(api, 'listQueue').mockResolvedValue({
      tasks: [],
      activeTaskId: null,
      vault: { unlocked: true, unlockedBy: 'phone', unlockedAt: null, authorizedClients: 1 }
    });
    vi.spyOn(api, 'listHostActions').mockResolvedValue({ actions: [], pendingCount: 0 });
    vi.spyOn(api, 'listJobWatches').mockResolvedValue({ watches: [], activeCount: 0 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => {});

    expect(document.getElementById(SPLASH_ELEMENT_ID)).toBe(splash);
    render(<App apiClient={api} />);

    await waitFor(() => {
      expect(document.getElementById(SPLASH_ELEMENT_ID)).toBeNull();
    });
  });
});
