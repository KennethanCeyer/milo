#!/usr/bin/env node
/**
 * Captures real, zero-sensitive-data Light and Dark mobile UI screenshots
 * from the compiled mobile/dist + ephemeral daemon in /tmp for milo.uplang.dev docs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const websiteRoot = path.resolve(__dirname, '..');
const miloRoot = path.resolve(websiteRoot, '..');
const outDir = path.join(websiteRoot, 'public/assets/docs');
fs.mkdirSync(outDir, { recursive: true });

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const candidates = [
    'playwright',
    'playwright-core',
    path.join(os.homedir(), '.npm-global/lib/node_modules/playwright'),
    '/tmp/pw-capture/node_modules/playwright-core'
  ];
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error('Playwright module not found.');
}

function findChromiumExecutable() {
  const cacheRoot = path.join(os.homedir(), '.cache/ms-playwright');
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const bin = path.join(cacheRoot, d, 'chrome-linux64/chrome');
      if (fs.existsSync(bin)) return bin;
    }
  }
  return undefined;
}

const { chromium } = loadPlaywright();
const { seedSampleWorkspace } = await import(path.join(miloRoot, 'infra/seed-workspace.mjs'));
const { createEncryptedVault, RuntimeKeyVault } = await import(path.join(miloRoot, 'daemon/dist/crypto/vault.js'));
const { DaemonDatabase } = await import(path.join(miloRoot, 'daemon/dist/db/database.js'));
const { WorkspaceManager } = await import(path.join(miloRoot, 'daemon/dist/files/workspace.js'));
const { AgentRunner } = await import(path.join(miloRoot, 'daemon/dist/agent/runner.js'));
const { QueueManager } = await import(path.join(miloRoot, 'daemon/dist/queue/manager.js'));
const { DaemonServer } = await import(path.join(miloRoot, 'daemon/dist/server.js'));

function saveWebp(pngBuf, outBaseName) {
  const tmpPng = path.join(os.tmpdir(), `${outBaseName}-${process.pid}.png`);
  const outWebp = path.join(outDir, `${outBaseName}.webp`);
  fs.writeFileSync(tmpPng, pngBuf);
  try {
    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', tmpPng, '-vcodec', 'libwebp', '-lossless', '0', '-quality', '88', '-compression_level', '6', outWebp],
      { stdio: 'inherit' }
    );
  } finally {
    fs.rmSync(tmpPng, { force: true });
  }
  const kb = (fs.statSync(outWebp).size / 1024).toFixed(1);
  console.log(`[capture] wrote public/assets/docs/${outBaseName}.webp (${kb} KB)`);
}

async function setTheme(page, theme) {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('milo_theme_v1', t); } catch {}
  }, theme);
  await page.waitForTimeout(180);
}

async function auditUi(page, label) {
  const report = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    const text = document.body.innerText || '';
    const emoji = text.match(/\p{Extended_Pictographic}/u);
    return {
      overflow,
      emoji: emoji ? emoji[0] : null
    };
  });
  assert.equal(report.overflow, false, `[${label}] horizontal overflow detected`);
  assert.equal(report.emoji, null, `[${label}] emoji detected: ${report.emoji}`);
}

async function capturePair(page, baseName) {
  await setTheme(page, 'light');
  await auditUi(page, `${baseName}-light`);
  saveWebp(await page.screenshot(), `${baseName}-light`);

  await setTheme(page, 'dark');
  await auditUi(page, `${baseName}-dark`);
  saveWebp(await page.screenshot(), `${baseName}-dark`);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-website-docs-cap-'));
  const fp = crypto.createHash('sha256').update('docs-demo-iphone').digest('hex');
  const proxySecret = crypto.randomBytes(16).toString('hex');
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyDEMO_PLACEHOLDER_KEY_00000', [
    { label: 'iphone-demo', fingerprint: fp }
  ]);
  const unlockKey = clientUnlockKeys['iphone-demo'];

  const runtime = new RuntimeKeyVault(vault);
  runtime.importCodex(fp, unlockKey, {
    accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.demo',
    chatgptAccountId: 'demo'
  });

  const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
  const workspaceDir = path.join(tmp, 'workspace');
  seedSampleWorkspace(workspaceDir);
  for (const dir of ['repos/api-gateway', 'repos/ios-app', 'repos/shaders']) {
    fs.mkdirSync(path.join(workspaceDir, dir), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, dir, 'README.md'), `# ${dir}\n`);
  }
  const workspace = new WorkspaceManager(workspaceDir);

  const projCore = db.createProject({ name: 'Core Server', directory: 'src' });
  const projMobile = db.createProject({ name: 'Mobile Client', directory: 'repos/ios-app' });
  db.createProject({ name: 'API Gateway', directory: 'repos/api-gateway' });
  db.createProject({ name: 'Shaders', directory: 'repos/shaders' });

  db.createSession({ projectId: null, title: 'Release planning and architecture review' });
  const coreSes = db.createSession({ projectId: projCore.id, title: 'Single-writer queue and Passkey audit' });
  const macSes = db.createSession({
    projectId: projMobile.id,
    title: 'Cross-OS build verification',
    executionTarget: 'federated',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    peerId: 'mac-runner'
  });

  db.upsertFederationPeer({
    peerId: 'mac-runner',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    status: 'online',
    arch: 'arm64',
    agents: ['codex', 'claude']
  });
  db.upsertFederationPeer({
    peerId: 'win-runner',
    hostName: 'Windows PC',
    hostOs: 'windows',
    status: 'online',
    arch: 'x86_64',
    agents: ['claude', 'gemini']
  });
  db.upsertFederationPeer({
    peerId: 'milo-runner',
    hostName: 'Linux GPU',
    hostOs: 'linux',
    status: 'online',
    arch: 'x86_64',
    agents: ['codex', 'opencode']
  });

  const fedRunTask = db.createTask({
    prompt: 'Build and sign iOS Capacitor IPA on Mac Studio',
    model: 'claude:claude-sonnet-4-6',
    thinkingBudget: 4096,
    clientCn: 'iphone-demo',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    peerId: 'mac-runner'
  });
  db.updateTaskStatus(fedRunTask.id, 'running');
  db.createTask({
    prompt: 'Run Vulkan shader & Win32 verification on Windows PC',
    model: 'codex:gpt-6.3-astra',
    thinkingBudget: 4096,
    clientCn: 'iphone-demo',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Windows PC',
    hostOs: 'windows',
    peerId: 'win-runner'
  });
  db.createTask({
    prompt: 'Run Linux CI coverage suite on milo-runner',
    model: 'gemini-4-neon',
    thinkingBudget: 4096,
    clientCn: 'iphone-demo',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Linux GPU',
    hostOs: 'linux',
    peerId: 'milo-runner'
  });

  // Seed demo token usage + tool execution observability metrics
  db.recordTokenUsage({
    sessionId: coreSes.id,
    projectId: projCore.id,
    projectName: projCore.name,
    sessionTitle: coreSes.title,
    provider: 'claude',
    authSource: 'api_key',
    model: 'claude:claude-sonnet-4-6',
    inputTokens: 540000,
    outputTokens: 128000,
    thoughtTokens: 64000,
    cachedTokens: 210000,
    totalTokens: 732000,
    estimatedCostUsd: 2.84
  });
  db.recordTokenUsage({
    sessionId: macSes.id,
    projectId: projMobile.id,
    projectName: projMobile.name,
    sessionTitle: macSes.title,
    provider: 'codex',
    authSource: 'oauth',
    model: 'codex:gpt-6.3-astra',
    inputTokens: 320000,
    outputTokens: 76000,
    thoughtTokens: 18000,
    cachedTokens: 85000,
    totalTokens: 414000,
    estimatedCostUsd: 1.12
  });
  db.recordTokenUsage({
    sessionId: null,
    projectId: null,
    projectName: 'General',
    sessionTitle: 'Release planning and architecture review',
    provider: 'gemini',
    authSource: 'api_key',
    model: 'gemini-4-neon',
    inputTokens: 280000,
    outputTokens: 61000,
    thoughtTokens: 22000,
    cachedTokens: 90000,
    totalTokens: 363000,
    estimatedCostUsd: 0.74
  });
  if (typeof db.recordToolExecution === 'function') {
    const tools = [
      ['read_file', 'read', 'ok', 18],
      ['edit_file', 'write', 'ok', 42],
      ['run_command', 'shell', 'ok', 410],
      ['federation_session', 'shell', 'ok', 920],
      ['git_create_pr', 'push', 'ok', 310]
    ];
    for (const [toolName, category, status, durationMs] of tools) {
      db.recordToolExecution({
        taskId: fedRunTask.id,
        sessionId: macSes.id,
        projectId: projMobile.id,
        toolName,
        category,
        status,
        durationMs
      });
    }
  }

  const provider = {
    async *streamTurn(params) {
      if (params.history.at(-1)?.role !== 'tool') {
        yield { kind: 'thought', text: 'Checking Uplift auth middleware and single-writer worker lease invariants.' };
        yield { kind: 'function_call', name: 'read_file', args: { path: 'src/server.ts' } };
        return;
      }
      yield { kind: 'thought', text: 'Verified worker_leases acquisition, Passkey cookie flags, and Vault v2 zeroization.' };
      yield {
        kind: 'text',
        text: `**Audit complete:** Inspected [server.ts](workspace://src/server.ts).\n\n- Single-writer SQLite WAL lease is active (\`worker_leases\`)\n- Blue-Green standby swap completed with **0 dropped connections**\n- RAM-only Vault v2 scrubs temporary buffers via \`Buffer.fill(0)\``
      };
    }
  };

  const runner = new AgentRunner({ workspace, provider });
  const queue = new QueueManager({ db, vault: runtime, runner, autoLockOnDrain: false });
  const daemonServer = new DaemonServer({
    db,
    vault: runtime,
    workspace,
    queue,
    trustedProxySecret: proxySecret,
    staticDir: path.join(miloRoot, 'mobile/dist')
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
          'x-client-cert-cn': 'iphone-demo'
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
  const baseUrl = `http://127.0.0.1:${proxyServer.address().port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath: findChromiumExecutable()
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    colorScheme: 'dark',
    locale: 'en-US'
  });
  const page = await context.newPage();
  await page.route('**/api/models*', (route) =>
    route.fulfill({
      json: {
        stale: [],
        models: [
          { id: 'claude:claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
          { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }
        ]
      }
    })
  );
  await page.route('**/api/push', (route) => route.fulfill({ json: { publicKey: 'demo-vapid-key', subscribed: false } }));

  try {
    // 1. Home + Federation Bar
    await page.goto(`${baseUrl}/#pair=${encodeURIComponent(unlockKey)}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="federation-summary-bar"]');
    await page.waitForSelector('[data-testid="general-sessions-group"]');
    await page.waitForTimeout(250);
    await capturePair(page, 'home-federation');

    // 2. Federated Queue Sheet (OS Icons + Delegated Tasks)
    await page.locator(`[data-testid="session-row-${macSes.id}"] .session-row-main`).click();
    await page.waitForSelector('[data-testid="session-header-host-badge"]');
    await page.click('[data-testid="inline-queue-btn"]');
    await page.waitForSelector('[data-testid="queue-panel"]');
    await page.waitForTimeout(250);
    await capturePair(page, 'queue-federated');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    await page.click('[aria-label="Back to sessions"]');
    await page.waitForSelector('[data-testid="sessions-home"]');

    // 3. Usage & Observability Sheet
    await page.click('[data-testid="usage-btn"]');
    await page.waitForSelector('[data-testid="usage-pie-chart"]');
    await page.waitForTimeout(250);
    await capturePair(page, 'usage-observability');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // 4. Live Chat Stream + Think Fold + File Link
    await page.locator(`[data-testid="session-row-${coreSes.id}"] .session-row-main`).click();
    await page.waitForSelector('[data-testid="agent-stream"]');
    await page.fill('textarea[aria-label="Message input"]', 'Audit single-writer queue and Passkey security');
    await page.click('[aria-label="Send"]');
    await page.waitForSelector('[data-testid="llm-file-link"]', { timeout: 10000 });
    await page.locator('[data-testid="think-fold"] .think-toggle').first().click();
    await page.waitForSelector('[data-testid="think-body"]');
    await page.waitForTimeout(250);
    await capturePair(page, 'chat-stream');

    // 5. Workspace Explorer & CodeMirror 6 Editor
    await page.click('[data-testid="llm-file-link"]');
    await page.waitForSelector('[data-testid="code-editor"]');
    await page.waitForTimeout(250);
    await capturePair(page, 'explorer-editor');

    // 6. Settings + 2FA Setup QR & KeePass URI
    await page.click('[aria-label="Agent and security settings"]');
    await page.waitForSelector('[data-testid="twofa-settings-section"]');
    await page.locator('[data-testid="twofa-settings-section"]').scrollIntoViewIfNeeded();
    await page.click('[data-testid="twofa-start-setup-btn"]');
    await page.waitForSelector('[data-testid="twofa-enrollment"]');
    await page.locator('[data-testid="twofa-enrollment"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    await capturePair(page, 'settings-security');

    console.log('[capture] All 12 Light/Dark live UI screenshots captured successfully.');
  } finally {
    await context.close();
    await browser.close();
    await new Promise((r) => proxyServer.close(() => r()));
    await daemonServer.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[capture] fatal:', err);
  process.exit(1);
});
