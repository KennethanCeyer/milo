import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { seedSampleWorkspace } from '../infra/seed-workspace.mjs';
import { createEncryptedVault, RuntimeKeyVault } from '../daemon/dist/crypto/vault.js';
import { DaemonDatabase } from '../daemon/dist/db/database.js';
import { WorkspaceManager } from '../daemon/dist/files/workspace.js';
import { AgentRunner } from '../daemon/dist/agent/runner.js';
import { QueueManager } from '../daemon/dist/queue/manager.js';
import { DaemonServer } from '../daemon/dist/server.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const SCREENSHOT_DIR =
  process.argv[2] ||
  path.join(os.tmpdir(), 'milo-e2e-screenshots');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function auditPageDesign(page, label) {
  const report = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const allEls = Array.from(document.querySelectorAll('*'));
    const shadowEls = [];
    for (const el of allEls) {
      const style = window.getComputedStyle(el);
      if (style.boxShadow && style.boxShadow !== 'none') {
        shadowEls.push(`${el.tagName}.${el.className}: ${style.boxShadow}`);
      }
      if (style.textShadow && style.textShadow !== 'none') {
        shadowEls.push(`${el.tagName} text-shadow: ${style.textShadow}`);
      }
    }
    const text = document.body.innerText || '';
    const emojiMatch = text.match(/\p{Extended_Pictographic}/u);
    const loadedFonts = Array.from(document.fonts)
      .filter((f) => f.status === 'loaded')
      .map((f) => f.family.replace(/['"]/g, ''));
    return {
      overflow,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      shadowCount: shadowEls.length,
      shadowEls: shadowEls.slice(0, 5),
      hasEmoji: Boolean(emojiMatch),
      emoji: emojiMatch ? emojiMatch[0] : null,
      loadedFonts: Array.from(new Set(loadedFonts))
    };
  });

  assert.equal(report.overflow, false, `[${label}] Horizontal overflow detected: ${report.scrollWidth} > ${report.innerWidth}`);
  assert.equal(report.shadowCount, 0, `[${label}] Drop shadow violation: ${report.shadowEls.join(', ')}`);
  assert.equal(report.hasEmoji, false, `[${label}] Emoji violation: ${report.emoji}`);
  return report;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-e2e-'));
  const fp = crypto.createHash('sha256').update('e2e-iphone').digest('hex');
  const proxySecret = crypto.randomBytes(16).toString('hex');

  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyE2E_DEMO_GEMINI_KEY_1234', [
    { label: 'iphone', fingerprint: fp }
  ]);
  const unlockKey = clientUnlockKeys['iphone'];

  const runtime = new RuntimeKeyVault(vault);
  runtime.importCodex(fp, unlockKey, {
    accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.test',
    chatgptAccountId: 'e2e'
  });
  const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
  const workspaceDir = path.join(tmp, 'workspace');
  seedSampleWorkspace(workspaceDir);
  const workspace = new WorkspaceManager(workspaceDir);

  let holdQueueTask = false;
  let releaseHold = null;

  const provider = {
    async *streamTurn(params) {
      if (params.history.at(-1)?.role !== 'tool') {
        yield { kind: 'thought', text: 'Checking server configuration and media files in the project.' };
        yield { kind: 'function_call', name: 'read_file', args: { path: 'src/server.ts' } };
        return;
      }
      yield { kind: 'thought', text: 'Cross-checking server paths and referenced files.' };
      if (holdQueueTask) {
        await new Promise((r) => {
          releaseHold = r;
        });
      }
      yield {
        kind: 'text',
        text: `**Completed:** Edit the server code in [server.ts](workspace://src/server.ts), and view media in \`media/preview.png\` and [demo.mp4](workspace://media/demo.mp4).`
      };
    }
  };

  const runner = new AgentRunner({ workspace, provider });
  const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });

  const mobileDist = path.resolve(fileURLToPath(new URL('../mobile/dist', import.meta.url)));
  const daemonServer = new DaemonServer({
    db,
    vault: runtime,
    workspace,
    queue,
    trustedProxySecret: proxySecret,
    staticDir: mobileDist
  });

  const { port: backendPort } = await daemonServer.listen(0, '127.0.0.1');

  const proxyServer = http.createServer((req, res) => {
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: backendPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          'x-proxy-secret': proxySecret,
          'x-client-cert-verify': 'SUCCESS',
          'x-client-cert-fingerprint': fp,
          'x-client-cert-cn': 'iphone-13'
        }
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 500, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    req.pipe(proxyReq);
  });

  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
  const proxyPort = proxyServer.address().port;
  const baseUrl = `http://127.0.0.1:${proxyPort}`;

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      colorScheme: 'dark'
    });
    const page = await context.newPage();
    await page.route('**/api/models*', route => route.fulfill({ json: { stale: [], models: [
      { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'medium' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }
    ] } }));

    await page.route('**/api/push', route => route.fulfill({json: { publicKey: 'unused', subscribed: false }}));
    // Emulate WebKit's switch capability to check hit targets without claiming physical feedback.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'vibrate', { configurable: true, value: undefined });
      Object.defineProperty(HTMLInputElement.prototype, 'switch', { configurable: true, value: false });
    });
    // 1. Open via #pair=<unlockKey> fragment -> lands on Sessions empty state (2 bottom tabs only!)
    await page.goto(`${baseUrl}/#pair=${encodeURIComponent(unlockKey)}`, { waitUntil: 'networkidle' });
    assert.equal(page.url().includes('#pair='), false, 'Pairing fragment must be scrubbed');
    const navTabCount = await page.locator('nav.bottom-nav .nav-tab').count();
    assert.equal(navTabCount, 2, 'Bottom nav must have exactly 2 tabs (Sessions & Files, no Queue tab)');

    const tabs = page.locator('nav.bottom-nav .nav-tab');
    const sessions = tabs.filter({ hasText: 'Sessions' });
    const files = tabs.filter({ hasText: 'Files' });
    assert.equal(await sessions.locator('.tap-target').count(), 0);
    assert.equal(await files.locator('.tap-target input[switch]').count(), 1);
    await files.tap();
    assert.equal(await files.getAttribute('aria-current'), 'page');
    assert.equal(await files.locator('.tap-target').count(), 0);
    await files.tap();
    await sessions.tap();
    assert.equal(await sessions.getAttribute('aria-current'), 'page');

    // 2. Create first Project via Explorer Directory Picker -> select /src
    await page.click('[data-testid="empty-new-session-btn"]');
    await page.waitForSelector('[data-testid="new-session-sheet"]');
    await page.click('[data-testid="open-dir-picker-btn"]');
    await page.waitForSelector('[data-testid="directory-picker"]');
    await page.click('[data-testid="picker-row-src"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'directory-picker-dark');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-directory-picker-dark.png') });
    await page.click('[data-testid="confirm-directory-btn"]');

    await page.fill('#project-name-input', 'Core Server');
    await page.click('[data-testid="create-project-btn"]');
    await page.waitForSelector('[data-testid="start-session-btn"]');
    await page.fill('#session-title-input', 'API and security audit');
    await page.click('[data-testid="start-session-btn"]');
    await page.waitForSelector('[data-testid="agent-stream"]');

    // 3. Send prompt in session -> real-time Think Fold View & clickable file links
    await page.setInputFiles('input[type=file]', { name: 'audit.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture') });
    await page.waitForSelector('[aria-label="Remove audit.txt"]');
    await page.fill('textarea[aria-label="Message input"]', 'Check the server files and media configuration');
    await page.click('[aria-label="Send"]');
    await page.waitForSelector('[data-testid="llm-file-link"]', { timeout: 10000 });

    await page.waitForFunction(() => document.querySelector('.inline-picture img')?.naturalWidth > 0);
    assert.equal(await page.locator('.prompt-bubble').first().innerText().then(s => s.includes('audit.txt')), true);
    const thinkToggle = page.locator('[data-testid="think-fold"] .think-toggle').first();
    assert.equal(await thinkToggle.getAttribute('aria-expanded'), 'false');
    await thinkToggle.click();
    await page.waitForSelector('[data-testid="think-body"] .activity-path');
    assert.equal(await page.locator('.activity-step').count(), 3);
    assert.equal(await page.locator('[data-testid="rich-message"]').isVisible(), true);
    await page.waitForSelector('[data-testid="toast"]', { state: 'hidden' });
    await auditPageDesign(page, 'activity-expanded');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '09-activity-expanded.png') });
    await thinkToggle.click();

    // Queue 2 more tasks to showcase inline queue pill & full-width docked composer
    holdQueueTask = true;
    await page.fill('textarea[aria-label="Message input"]', 'Review monochrome token coverage');
    await page.click('[aria-label="Send"]');
    const liveToggle = page.locator('.think-toggle').last();
    await page.waitForSelector('.think-toggle [data-testid="live-indicator-running"]');
    await page.waitForFunction(() => document.querySelector('.think-toggle .live-indicator')?.closest('.think-toggle')?.textContent.includes('3 steps'));
    assert.equal(await liveToggle.getAttribute('aria-expanded'), 'false');
    await page.fill('textarea[aria-label="Message input"]', 'Summarize final test results');
    await page.click('[aria-label="Send"]');
    await page.waitForSelector('[data-testid="queue-banner"]');
    await page.waitForSelector('.queue-preview');
    assert.equal(await page.locator('.task-turn').count(), 2);

    // Open stepped Effort Slider tray in composer for visual audit
    const modelTrigger = page.getByRole('button', { name: 'Model', exact: true });
    const modelDialog = page.getByRole('dialog', { name: 'Choose model' });
    assert.equal(await modelTrigger.locator('input[switch]').count(), 1);
    await modelTrigger.tap();
    await modelDialog.waitFor();
    await auditPageDesign(page, 'model-picker');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '09-model-picker.png') });
    const astra = modelDialog.getByRole('button', { name: 'GPT-6.3 Astra' });
    if (await astra.getAttribute('aria-pressed') === 'true') {
      await modelDialog.getByRole('button', { name: 'Gemini 4 Neon' }).tap();
      await modelTrigger.tap();
    }
    assert.equal(await astra.locator('input[switch]').count(), 1);
    await astra.tap();
    await modelDialog.waitFor({ state: 'hidden' });
    assert.match(await modelTrigger.innerText(), /GPT-6.3 Astra/);
    await page.click('[data-testid="effort-trigger-btn"]');
    await page.waitForSelector('[data-testid="effort-slider"]');
    const slider = page.getByRole('slider', { name: 'Thinking effort level' });
    const tapTicks = page.locator('.effort-touch-tick');
    assert.equal(await tapTicks.count(), 7);
    await tapTicks.nth(4).tap();
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Max');
    await tapTicks.nth(0).tap();
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Low');
    await slider.press('End');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Persistent');
    await page.setViewportSize({ width: 320, height: 640 });
    await auditPageDesign(page, 'small-screen-seven-levels');
    assert.equal(await page.locator('.effort-step-btn').count(), 0);
    assert.match(await page.locator('.effort-description').innerText(), /Persistent/);
    await page.setViewportSize({ width: 390, height: 844 });
    await slider.press('Home');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Low');
    const track = await slider.boundingBox();
    const touchSession = await context.newCDPSession(page);
    const touch = (type, fraction) => touchSession.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{
        x: track.x + 13 + fraction * (track.width - 26), y: track.y + 22
      }]
    });
    await touch('touchStart', 0);
    await page.waitForTimeout(240);
    await touch('touchMove', 1 / 6);
    await touch('touchMove', 2 / 6);
    await touch('touchMove', 3 / 6);
    await page.waitForFunction(() => document.querySelector('.effort-range-input').value === '3');
    await touch('touchMove', 2 / 6);
    await touch('touchMove', 1 / 6);
    await touch('touchEnd');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Medium');
    assert.equal(await tapTicks.evaluateAll(nodes => nodes.some(node => node.style.translate)), false);
    await touchSession.detach();
    await page.mouse.move(track.x + 13 + (track.width - 26) / 4, track.y + 22);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width / 2, track.y + 22, { steps: 6 });
    await page.mouse.up();
    assert.equal(await slider.getAttribute('aria-valuetext'), 'XHigh');
    await page.waitForTimeout(350);
    const darkReport = await auditPageDesign(page, 'session-dark');
    console.log('Loaded fonts:', darkReport.loadedFonts);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-session-dark.png') });

    // Light theme session view (with stepped Effort slider & live running indicator!)
    await page.click('[aria-label="Toggle theme"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'session-light');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-session-light.png') });
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await page.click('[aria-label="Toggle theme"]');
    await liveToggle.click();
    await page.waitForSelector('[data-testid="think-body"]');
    await page.setViewportSize({ width: 320, height: 640 });
    await auditPageDesign(page, 'small-screen-live');
    await page.setViewportSize({ width: 390, height: 844 });

    // 4. Open Inline Queue Sheet (NO Queue tab!)
    await page.click('[data-testid="inline-queue-btn"]');
    await page.waitForSelector('[data-testid="inline-queue-sheet"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'inline-queue-dark');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-inline-queue-dark.png') });
    await page.click('[aria-label="Close queue"]');

    holdQueueTask = false;
    releaseHold?.();
    await queue.waitForIdle();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="rich-message"]').length === 3);
    assert.equal(await page.locator('.think-toggle').nth(1).getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.think-toggle').nth(2).getAttribute('aria-expanded'), 'false');

    // 5. Return to Sessions Home -> add a second project (/docs) + session to showcase Project Group-By!
    await page.click('[aria-label="Back to sessions"]');
    await page.waitForSelector('[data-testid="sessions-home"]');

    await page.click('[data-testid="top-new-session-btn"]');
    await page.click('[data-testid="add-project-inline-btn"]');
    await page.click('[data-testid="open-dir-picker-btn"]');
    await page.waitForSelector('[data-testid="picker-row-docs"]');
    await page.click('[data-testid="picker-row-docs"]');
    await page.click('[data-testid="confirm-directory-btn"]');
    await page.fill('#project-name-input', 'Documentation');
    await page.click('[data-testid="create-project-btn"]');
    await page.fill('#session-title-input', 'Documentation cleanup');
    await page.click('[data-testid="start-session-btn"]');
    await page.click('[aria-label="Back to sessions"]');
    await page.waitForSelector('[data-testid="sessions-home"]');

    await auditPageDesign(page, 'sessions-grouped-dark');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-sessions-grouped-dark.png') });

    await page.click('[aria-label="Toggle theme"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'sessions-grouped-light');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '06-sessions-grouped-light.png') });
    await page.click('[aria-label="Toggle theme"]');

    // 6. Open session -> click LLM file link -> Code Editor
    await page.locator('.session-row-main').filter({ hasText: 'API and security audit' }).tap();
    await page.waitForSelector('[data-testid="llm-file-link"]');
    await page.locator('[data-testid="llm-file-link"]').first().click();
    await page.waitForSelector('[data-testid="code-editor"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'code-editor-dark');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '07-code-editor-dark.png') });

    // 7. Settings Sheet with Model & Effort dropdowns
    const beforePermission = await page.evaluate(() => Notification.permission);
    await page.click('[aria-label="Agent and security settings"]');
    await page.waitForSelector('[data-testid="settings-sheet"]');
    await page.waitForTimeout(150);
    await auditPageDesign(page, 'settings-dark');
    await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.active, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => Notification.permission), beforePermission);
    const worker = context.serviceWorkers().find(w => w.url().endsWith('/milo-push.js'));
    assert.ok(worker);
    const notification = await worker.evaluate(async () => {
      const delivered = new Promise(resolve => {
        self.registration.showNotification = async (title, options) => resolve({ title, options });
      });
      const event = new Event('push');
      event.data = { json: () => ({ status: 'completed', sessionId: 'ses_demo', taskId: 'tsk_demo', prompt: 'SECRET' }) };
      event.waitUntil = promise => promise;
      self.dispatchEvent(event);
      return delivered;
    });
    assert.equal(notification.title, 'Milo');
    assert.equal(notification.options.data.sessionId, 'ses_demo');
    assert.equal(JSON.stringify(notification).includes('SECRET'), false);
    await page.getByRole('checkbox', { name: 'Live web search' }).check();
    assert.equal(await page.evaluate(() => localStorage.getItem('milo_live_search')), 'on');
    const settingsModel = page.getByRole('button', { name: 'Agent Model', exact: true });
    await settingsModel.tap();
    await modelDialog.waitFor();
    await page.keyboard.press('Escape');
    await modelDialog.waitFor({ state: 'hidden' });
    const haptics = page.getByRole('checkbox', { name: 'Tap haptics' });
    await haptics.uncheck();
    assert.equal(await page.locator('.tap-target').count(), 0);
    assert.equal(await tapTicks.count(), 0);
    await haptics.check();
    assert.ok(await page.locator('.tap-target').count() > 0);
    assert.equal(await tapTicks.count(), 7);
    await page.locator('.sheet-panel').evaluate(panel => panel.scrollTop = 0);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '08-settings-dark.png') });

    console.log(`Milo E2E and 10 visual captures passed. Saved in ${SCREENSHOT_DIR}`);
  } finally {
    await browser.close();
    await new Promise((r) => proxyServer.close(() => r()));
    await daemonServer.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
