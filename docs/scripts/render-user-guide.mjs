#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const miloRoot = path.resolve(__dirname, '../..');
const reposRoot = path.resolve(miloRoot, '..');
const outDir = path.join(miloRoot, 'docs/images');
const upcomOutDir = path.join(reposRoot, 'upcom/docs/images');
const uppedOutDir = path.join(reposRoot, 'upped/docs/images');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(upcomOutDir, { recursive: true });
fs.mkdirSync(uppedOutDir, { recursive: true });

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
      // try next candidate
    }
  }
  throw new Error('Playwright module not found. Install playwright or set NODE_PATH.');
}
const { chromium } = loadPlaywright();

const { seedSampleWorkspace } = await import(path.join(miloRoot, 'infra/seed-workspace.mjs'));
const { createEncryptedVault, RuntimeKeyVault } = await import(path.join(miloRoot, 'daemon/dist/crypto/vault.js'));
const { generateTotp } = await import(path.join(miloRoot, 'daemon/dist/crypto/totp.js'));
const { DaemonDatabase } = await import(path.join(miloRoot, 'daemon/dist/db/database.js'));
const { WorkspaceManager } = await import(path.join(miloRoot, 'daemon/dist/files/workspace.js'));
const { AgentRunner } = await import(path.join(miloRoot, 'daemon/dist/agent/runner.js'));
const { QueueManager } = await import(path.join(miloRoot, 'daemon/dist/queue/manager.js'));
const { DaemonServer } = await import(path.join(miloRoot, 'daemon/dist/server.js'));

function embedWoffFont(family, weight, relPath) {
  const full = path.join(miloRoot, relPath);
  if (!fs.existsSync(full)) return '';
  const b64 = fs.readFileSync(full).toString('base64');
  return `@font-face { font-family: '${family}'; font-weight: ${weight}; src: url('data:font/woff;base64,${b64}') format('woff'); }`;
}
function embedWoff2Font(family, weight, relPath) {
  const abs = path.join(miloRoot, relPath);
  if (!fs.existsSync(abs)) return '';
  const b64 = fs.readFileSync(abs).toString('base64');
  return `@font-face { font-family: '${family}'; font-weight: ${weight}; src: url('data:font/woff2;base64,${b64}') format('woff2'); }`;
}

const fontFacesCss = [
  embedWoffFont('Gilroy', '400', 'mobile/public/fonts/Gilroy-Regular.woff'),
  embedWoffFont('Gilroy', '500 600', 'mobile/public/fonts/Gilroy-Medium.woff'),
  embedWoffFont('Gilroy', '700 800', 'mobile/public/fonts/Gilroy-Bold.woff'),
  embedWoff2Font('Roboto Mono', 400, 'node_modules/@fontsource/roboto-mono/files/roboto-mono-latin-400-normal.woff2'),
  embedWoff2Font('Roboto Mono', 500, 'node_modules/@fontsource/roboto-mono/files/roboto-mono-latin-500-normal.woff2'),
  embedWoff2Font('Roboto Mono', 700, 'node_modules/@fontsource/roboto-mono/files/roboto-mono-latin-700-normal.woff2')
]
  .filter(Boolean)
  .join('\n');

async function auditDesign(page, label, checkNoWrap = false) {
  const report = await page.evaluate((verifyNoWrap) => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const allEls = Array.from(document.querySelectorAll('*'));
    const shadows = [];
    for (const el of allEls) {
      const style = window.getComputedStyle(el);
      if (style.boxShadow && style.boxShadow !== 'none') shadows.push(`${el.tagName}.${el.className}`);
      if (style.textShadow && style.textShadow !== 'none') shadows.push(`${el.tagName} text-shadow`);
    }
    const text = document.body.innerText || '';
    const emojiMatch = text.match(/\p{Extended_Pictographic}/u);
    const hangulMatch = text.match(/[\uAC00-\uD7A3]/);
    const literalEntity = /&(amp|lt|gt|quot);/.exec(text);
    const wrappedBadges = [];
    const badgeSel = [
      '.exec-host-badge',
      '.federation-node-pill',
      '.federation-metric-chip',
      '.wu-status-tag',
      '.wu-status-badge',
      '.status-tag',
      '.action-pill',
      '.effort-trigger-pill',
      '.nav-badge',
      '.twofa-chip',
      '.usage-filter-chip',
      '.concurrency-status-pill',
      '.empty-projects-count'
    ].join(', ');
    for (const el of Array.from(document.querySelectorAll(badgeSel))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const st = window.getComputedStyle(el);
      if (rect.height > 36 || st.whiteSpace !== 'nowrap' || (verifyNoWrap && st.flexShrink !== '0')) {
        wrappedBadges.push(`${el.className}(${Math.round(rect.height)}px,${st.whiteSpace},shrink=${st.flexShrink})`);
      }
    }
    const stretchedToasts = [];
    for (const el of Array.from(document.querySelectorAll('.toast-bar, .wu-toast'))) {
      const rect = el.getBoundingClientRect();
      if (rect.height > 52) {
        stretchedToasts.push(`${el.className}(${Math.round(rect.height)}px)`);
      }
    }
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      shadows,
      emoji: emojiMatch ? emojiMatch[0] : null,
      hangul: hangulMatch ? hangulMatch[0] : null,
      literalEntity: literalEntity ? literalEntity[0] : null,
      wrappedBadges,
      stretchedToasts
    };
  }, checkNoWrap);
  assert.equal(report.overflow, false, `[${label}] Horizontal overflow detected`);
  assert.equal(report.shadows.length, 0, `[${label}] Drop shadow violation: ${report.shadows.join(', ')}`);
  assert.equal(report.emoji, null, `[${label}] Emoji violation: ${report.emoji}`);
  assert.equal(report.hangul, null, `[${label}] Non-English Hangul violation: ${report.hangul}`);
  assert.equal(report.literalEntity, null, `[${label}] Unescaped HTML entity violation: ${report.literalEntity}`);
  assert.equal(report.wrappedBadges.length, 0, `[${label}] Badge/pill wrapping violation: ${report.wrappedBadges.join(', ')}`);
  assert.equal(report.stretchedToasts.length, 0, `[${label}] Stretched toast violation: ${report.stretchedToasts.join(', ')}`);
}

async function boxOf(page, selector, nth = 0) {
  const loc = page.locator(selector).nth(nth);
  await loc.waitFor({ state: 'visible', timeout: 5000 });
  return loc.boundingBox();
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Renders an annotated guide PNG pairing a live captured phone/web UI screenshot
 * with pixel-accurate highlight frames and orthogonal pointer leader lines
 * connected to numbered step-by-step callout cards.
 */
async function renderAnnotatedShot(browser, opts) {
  const { outPath, kicker, title, subtitle, screenshotBuf, shotWidth, shotHeight, callouts } = opts;

  const canvasW = 1120;
  const padX = 36;
  const headerH = 92;
  const phoneScale = Math.min(360 / shotWidth, 680 / shotHeight);
  const imgW = Math.round(shotWidth * phoneScale);
  const imgH = Math.round(shotHeight * phoneScale);
  const imgX = padX;
  const imgY = headerH + 16;

  const cardsX = imgX + imgW + 108;
  const cardW = canvasW - cardsX - padX;
  const cardGap = 14;

  const cardHeights = callouts.map((c) => {
    const lines = Math.ceil(c.desc.length / 66);
    return Math.max(82, 50 + lines * 19);
  });
  const totalCardsH = cardHeights.reduce((a, b) => a + b, 0) + cardGap * Math.max(0, callouts.length - 1);
  const contentH = Math.max(imgH, totalCardsH);
  const canvasH = imgY + contentH + 36;

  const startY = imgY + Math.max(0, Math.round((imgH - totalCardsH) / 2));
  let curY = startY;
  const cardRects = callouts.map((c, idx) => {
    const h = cardHeights[idx];
    const rect = { x: cardsX, y: curY, w: cardW, h };
    curY += h + cardGap;
    return rect;
  });

  const svgParts = [];
  callouts.forEach((c, idx) => {
    const num = idx + 1;
    const card = cardRects[idx];
    const cardAnchorX = card.x;
    const cardAnchorY = Math.round(card.y + 26);

    if (c.box) {
      const bx = Math.round(imgX + c.box.x * phoneScale);
      const by = Math.round(imgY + c.box.y * phoneScale);
      const bw = Math.max(20, Math.round(c.box.width * phoneScale));
      const bh = Math.max(18, Math.round(c.box.height * phoneScale));

      const targetX = bx + bw;
      const targetY = Math.round(by + bh / 2);
      const elbowX = imgX + imgW + 24 + (idx % 4) * 16;

      svgParts.push(
        `<rect x="${bx - 2}" y="${by - 2}" width="${bw + 4}" height="${bh + 4}" rx="6" fill="rgba(255,255,255,0.06)" stroke="#FFFFFF" stroke-width="1.8" stroke-dasharray="4 3"/>`,
        `<polyline points="${targetX + 2},${targetY} ${elbowX},${targetY} ${elbowX},${cardAnchorY} ${cardAnchorX - 4},${cardAnchorY}" fill="none" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/>`,
        `<circle cx="${targetX + 2}" cy="${targetY}" r="3.5" fill="#FFFFFF"/>`,
        `<circle cx="${cardAnchorX - 4}" cy="${cardAnchorY}" r="3" fill="#FFFFFF"/>`,
        `<circle cx="${bx - 2}" cy="${by - 2}" r="11" fill="#FFFFFF"/>`,
        `<text x="${bx - 2}" y="${by + 2}" text-anchor="middle" font-family="Roboto Mono, monospace" font-size="11" font-weight="700" fill="#000000">${num}</text>`
      );
    }
  });

  const dataUrl = `data:image/png;base64,${screenshotBuf.toString('base64')}`;
  const cardsHtml = callouts
    .map((c, idx) => {
      const r = cardRects[idx];
      return `
        <div class="callout-card" style="left:${r.x}px; top:${r.y}px; width:${r.w}px; min-height:${r.h}px;">
          <div class="callout-head">
            <span class="callout-badge">${idx + 1}</span>
            <span class="callout-title">${escapeHtml(c.title)}</span>
          </div>
          <p class="callout-desc">${escapeHtml(c.desc)}</p>
        </div>
      `;
    })
    .join('\n');

  const html = `<!doctype html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <style>
      ${fontFacesCss}
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: ${canvasW}px;
        height: ${canvasH}px;
        background: #09090B;
        color: #FAFAFA;
        font-family: 'Gilroy', 'Pretendard', -apple-system, BlinkMacSystemFont, sans-serif;
        -webkit-font-smoothing: antialiased;
        overflow: hidden;
      }
      .stage { position: relative; width: ${canvasW}px; height: ${canvasH}px; background: #09090B; }
      .header {
        position: absolute; left: ${padX}px; top: 22px; right: ${padX}px;
        display: flex; justify-content: space-between; align-items: flex-end; gap: 20px;
        padding-bottom: 14px; border-bottom: 1px solid #27272A;
      }
      .kicker { font-family: 'Roboto Mono', monospace; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #A1A1AA; margin-bottom: 4px; }
      .title { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #FFFFFF; }
      .subtitle { font-size: 12.5px; color: #A1A1AA; text-align: right; max-width: 390px; }
      .phone-frame {
        position: absolute; left: ${imgX}px; top: ${imgY}px; width: ${imgW}px; height: ${imgH}px;
        border: 1.5px solid #3F3F46; border-radius: 14px; overflow: hidden; background: #000000;
      }
      .phone-frame img { width: 100%; height: 100%; display: block; object-fit: cover; }
      .overlay { position: absolute; left: 0; top: 0; width: ${canvasW}px; height: ${canvasH}px; pointer-events: none; }
      .callout-card {
        position: absolute;
        background: #111113;
        border: 1px solid #27272A;
        border-radius: 10px;
        padding: 12px 14px;
      }
      .callout-head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
      .callout-badge {
        width: 22px; height: 22px; border-radius: 999px; background: #FFFFFF; color: #000000;
        font-family: 'Roboto Mono', monospace; font-size: 12px; font-weight: 700;
        display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
      }
      .callout-title { font-size: 14px; font-weight: 700; color: #FFFFFF; letter-spacing: -0.01em; }
      .callout-desc { font-size: 12.5px; line-height: 1.5; color: #D4D4D8; }
    </style>
  </head>
  <body>
    <div class="stage">
      <div class="header">
        <div>
          <div class="kicker">${escapeHtml(kicker)}</div>
          <div class="title">${escapeHtml(title)}</div>
        </div>
        <div class="subtitle">${escapeHtml(subtitle)}</div>
      </div>
      <div class="phone-frame">
        <img src="${dataUrl}" alt="${escapeHtml(title)}" />
      </div>
      ${cardsHtml}
      <svg class="overlay" viewBox="0 0 ${canvasW} ${canvasH}" xmlns="http://www.w3.org/2000/svg">
        ${svgParts.join('\n')}
      </svg>
    </div>
  </body>
  </html>`;

  const renderPage = await browser.newPage({ viewport: { width: canvasW, height: canvasH }, deviceScaleFactor: 2 });
  await renderPage.setContent(html, { waitUntil: 'load' });
  await renderPage.evaluate(() => document.fonts.ready);
  await auditDesign(renderPage, path.basename(outPath));
  await renderPage.screenshot({ path: outPath });
  await renderPage.close();
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`Captured annotated guide: ${path.relative(reposRoot, outPath)} (${kb} KB)`);
}

async function renderDiagramCard(browser, { outPath, kicker, title, subtitle, steps, terminalLines }) {
  const canvasW = 1120;
  const canvasH = 650;
  const stepHtml = steps
    .map(
      (s, i) => `
      <div class="step-box">
        <div class="step-head"><span class="badge">${i + 1}</span><span class="step-title">${escapeHtml(s.title)}</span></div>
        <p class="step-desc">${escapeHtml(s.desc)}</p>
        ${s.code ? `<code class="step-code">${escapeHtml(s.code)}</code>` : ''}
      </div>`
    )
    .join('');

  const arrowCount = Math.max(0, steps.length - 1);
  const arrowsSvg = Array.from({ length: arrowCount }, (_, i) => {
    const x1 = 36 + (i + 1) * 250 + i * 16 + 2;
    const x2 = x1 + 16;
    return `<line x1="${x1}" y1="196" x2="${x2}" y2="196" stroke="#FFFFFF" stroke-width="1.6"/>
            <polygon points="${x2},196 ${x2 - 6},192 ${x2 - 6},200" fill="#FFFFFF"/>`;
  }).join('');

  const html = `<!doctype html>
  <html lang="en">
  <head><meta charset="utf-8"><style>
    ${fontFacesCss}
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width:${canvasW}px; height:${canvasH}px; background:#09090B; color:#FAFAFA;
      font-family:'Liberation Sans', 'DejaVu Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      -webkit-font-smoothing: antialiased; overflow:hidden;
    }
    .wrap { position:relative; width:${canvasW}px; height:${canvasH}px; padding:26px 36px; display:flex; flex-direction:column; gap:18px; }
    .header { display:flex; justify-content:space-between; align-items:flex-end; gap:16px; padding-bottom:14px; border-bottom:1px solid #27272A; }
    .kicker { font-family:'Roboto Mono',monospace; font-size:11px; letter-spacing:0.08em; text-transform:uppercase; color:#A1A1AA; margin-bottom:4px; }
    .title { font-size:20px; font-weight:700; color:#FFFFFF; }
    .sub { font-size:12.5px; color:#A1A1AA; text-align:right; max-width:420px; }
    .grid { display:grid; grid-template-columns: repeat(${steps.length}, minmax(0, 1fr)); gap:16px; }
    .step-box { background:#111113; border:1px solid #27272A; border-radius:10px; padding:14px; display:flex; flex-direction:column; gap:8px; }
    .step-head { display:flex; align-items:center; gap:8px; }
    .badge { width:22px; height:22px; border-radius:999px; background:#FFFFFF; color:#000000; font-family:'Roboto Mono',monospace; font-size:12px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; }
    .step-title { font-size:13.5px; font-weight:700; color:#FFFFFF; }
    .step-desc { font-size:12px; line-height:1.5; color:#D4D4D8; }
    .step-code { font-family:'Roboto Mono',monospace; font-size:10.5px; color:#FAFAFA; background:#09090B; border:1px solid #27272A; border-radius:6px; padding:6px 8px; display:block; white-space:pre-wrap; overflow-wrap:anywhere; }
    .terminal { flex:1; background:#000000; border:1px solid #27272A; border-radius:10px; padding:14px 16px; font-family:'Roboto Mono',monospace; font-size:11.5px; line-height:1.56; color:#E4E4E7; white-space:pre-wrap; overflow:hidden; }
    .arrows { position:absolute; left:0; top:0; width:${canvasW}px; height:${canvasH}px; pointer-events:none; }
  </style></head>
  <body>
    <div class="wrap">
      <div class="header">
        <div><div class="kicker">${escapeHtml(kicker)}</div><div class="title">${escapeHtml(title)}</div></div>
        <div class="sub">${escapeHtml(subtitle)}</div>
      </div>
      <div class="grid">${stepHtml}</div>
      <div class="terminal">${terminalLines.map((l) => escapeHtml(l)).join('\n')}</div>
      <svg class="arrows" viewBox="0 0 ${canvasW} ${canvasH}">${arrowsSvg}</svg>
    </div>
  </body></html>`;

  const p = await browser.newPage({ viewport: { width: canvasW, height: canvasH }, deviceScaleFactor: 2 });
  await p.setContent(html, { waitUntil: 'load' });
  await p.evaluate(() => document.fonts.ready);
  await auditDesign(p, path.basename(outPath));
  await p.screenshot({ path: outPath });
  await p.close();
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`Captured workflow diagram: ${path.relative(reposRoot, outPath)} (${kb} KB)`);
}

async function runMiloLiveCapture(browser) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-guide-live-'));
  const fp = crypto.createHash('sha256').update('guide-iphone').digest('hex');
  const proxySecret = crypto.randomBytes(16).toString('hex');
  const { vault, clientUnlockKeys } = createEncryptedVault('AIzaSyGUIDE_CAPTURE_KEY_12345', [
    { label: 'iphone-15', fingerprint: fp }
  ]);
  const unlockKey = clientUnlockKeys['iphone-15'];

  const runtime = new RuntimeKeyVault(vault);
  runtime.importCodex(fp, unlockKey, {
    accessToken: 'header.' + Buffer.from('{"exp":4102444800}').toString('base64url') + '.test',
    chatgptAccountId: 'guide'
  });
  const db = new DaemonDatabase(path.join(tmp, 'daemon.sqlite'));
  const workspaceDir = path.join(tmp, 'workspace');
  seedSampleWorkspace(workspaceDir);

  for (const dir of ['repos/alpha', 'repos/beta', 'repos/gamma', 'repos/delta', 'repos/epsilon', 'repos/milo-api', 'repos/upcom-core']) {
    fs.mkdirSync(path.join(workspaceDir, dir), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, dir, 'README.md'), `# ${dir}\n`);
  }
  const workspace = new WorkspaceManager(workspaceDir);

  const seededProjects = [
    db.createProject({ name: 'Core Server', directory: 'src' }),
    db.createProject({ name: 'Documentation', directory: 'docs' }),
    db.createProject({ name: 'alpha', directory: 'repos/alpha' }),
    db.createProject({ name: 'beta', directory: 'repos/beta' }),
    db.createProject({ name: 'gamma', directory: 'repos/gamma' }),
    db.createProject({ name: 'delta', directory: 'repos/delta' }),
    db.createProject({ name: 'upcom-core', directory: 'repos/upcom-core' })
  ];
  db.createSession({ projectId: null, title: 'Architecture planning and release checklist' });
  const coreSes = db.createSession({ projectId: seededProjects[0].id, title: 'API routing and 2FA security audit' });
  const macSes = db.createSession({
    projectId: seededProjects[1].id,
    title: 'iOS native build and signing',
    executionTarget: 'federated',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    peerId: 'mac-studio'
  });

  db.upsertFederationPeer({
    peerId: 'mac-studio',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    status: 'online',
    arch: 'arm64',
    agents: ['codex', 'claude']
  });
  db.upsertFederationPeer({
    peerId: 'win-workstation',
    hostName: 'Windows PC',
    hostOs: 'windows',
    status: 'online',
    arch: 'x86_64',
    agents: ['codex', 'opencode']
  });
  db.upsertFederationPeer({
    peerId: 'linux-gpu',
    hostName: 'Linux GPU',
    hostOs: 'linux',
    status: 'idle',
    arch: 'x86_64',
    agents: ['claude', 'aider']
  });

  const fedRunTask = db.createTask({
    prompt: 'Sign iOS Capacitor build on Mac Studio',
    model: 'codex:gpt-6.3-astra',
    thinkingBudget: 4096,
    clientCn: 'iphone-15',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Mac Studio',
    hostOs: 'macos',
    peerId: 'mac-studio'
  });
  db.updateTaskStatus(fedRunTask.id, 'running');
  db.createTask({
    prompt: 'Run Playwright visual regression on Windows PC',
    model: 'claude:claude-sonnet-4-5',
    thinkingBudget: 4096,
    clientCn: 'iphone-15',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Windows PC',
    hostOs: 'windows',
    peerId: 'win-workstation'
  });
  db.createTask({
    prompt: 'Verify Linux GPU CUDA benchmark',
    model: 'gemini-4-neon',
    thinkingBudget: 4096,
    clientCn: 'iphone-15',
    sessionId: macSes.id,
    executionTarget: 'federated',
    hostName: 'Linux GPU',
    hostOs: 'linux',
    peerId: 'linux-gpu'
  });

  db.recordTokenUsage({
    sessionId: coreSes.id,
    projectId: seededProjects[0].id,
    projectName: seededProjects[0].name,
    sessionTitle: coreSes.title,
    provider: 'gemini',
    authSource: 'api_key',
    model: 'gemini-4-neon',
    inputTokens: 620000,
    outputTokens: 145000,
    thoughtTokens: 82000,
    cachedTokens: 180000,
    totalTokens: 847000,
    estimatedCostUsd: 3.694
  });
  db.recordTokenUsage({
    sessionId: null,
    projectId: null,
    projectName: 'General',
    sessionTitle: 'Architecture planning and release checklist',
    provider: 'gemini',
    authSource: 'api_key',
    model: 'gemini-4-argon',
    inputTokens: 410000,
    outputTokens: 95000,
    thoughtTokens: 30000,
    cachedTokens: 90000,
    totalTokens: 535000,
    estimatedCostUsd: 0.41525
  });
  db.recordTokenUsage({
    sessionId: coreSes.id,
    projectId: seededProjects[0].id,
    projectName: seededProjects[0].name,
    sessionTitle: coreSes.title,
    provider: 'codex',
    authSource: 'oauth',
    model: 'codex:gpt-6.3-astra',
    inputTokens: 240000,
    outputTokens: 58000,
    thoughtTokens: 12000,
    cachedTokens: 40000,
    totalTokens: 310000,
    estimatedCostUsd: 0.98
  });

  const provider = {
    async *streamTurn(params) {
      if (params.history.at(-1)?.role !== 'tool') {
        yield { kind: 'thought', text: 'Inspecting server routing and mTLS header validation.' };
        yield { kind: 'function_call', name: 'read_file', args: { path: 'src/server.ts' } };
        return;
      }
      yield { kind: 'thought', text: 'Verified TOTP verification flow and certificate bindings.' };
      yield {
        kind: 'text',
        text: `**Security audit complete:** Review the server entry point in [server.ts](workspace://src/server.ts). Optional 2FA (Google Authenticator or KeePassXC) and single-use recovery codes are ready to enable in Settings.`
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
          'x-client-cert-cn': 'iphone-15'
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
          { id: 'codex:gpt-6.3-astra', label: 'GPT-6.3 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }
        ]
      }
    })
  );
  await page.route('**/api/push', (route) => route.fulfill({ json: { publicKey: 'unused', subscribed: false } }));

  try {
    // STEP 1: Home View with Top-Level General Chat, Active Projects First, Collapsed Empty Projects Group, Usage & Settings
    await page.goto(`${baseUrl}/#pair=${encodeURIComponent(unlockKey)}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="general-sessions-group"]');
    await page.waitForSelector('[data-testid="federation-summary-bar"]');
    await page.waitForSelector('[data-testid="toggle-empty-projects-btn"]');
    await page.waitForTimeout(250);
    const emptyExpandedInit = await page.getAttribute('[data-testid="toggle-empty-projects-btn"]', 'aria-expanded');
    assert.equal(emptyExpandedInit, 'false', 'Empty projects group must be collapsed by default');
    await auditDesign(page, 'milo-home-390-dark', true);

    // Narrow 320px iPhone SE anti-wrapping & Light/Dark layout regression gate
    await page.setViewportSize({ width: 320, height: 667 });
    await page.waitForTimeout(150);
    await auditDesign(page, 'milo-home-320-dark', true);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.waitForTimeout(120);
    await auditDesign(page, 'milo-home-320-light', true);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);

    const shot1 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-01-home-general.png'),
      kicker: 'STEP 01 / MILO HOME AND FEDERATION',
      title: 'Federation Node Bar, General Chat, and Active Projects First',
      subtitle: 'See connected Cloud VM, macOS, Windows, and Linux nodes right at the top',
      screenshotBuf: shot1,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="federation-summary-bar"]'),
          title: 'Live Federation Node Summary Bar',
          desc: 'Shows connected Cloud VM and external macOS, Windows, and Linux peers with live OS icons and active delegated task counts.'
        },
        {
          box: await boxOf(page, '[data-testid="general-sessions-group"]'),
          title: 'Top-Level General Sessions (No Project)',
          desc: 'Start standalone chats across your workspace without creating a project; each row shows its Cloud VM or federated execution host.'
        },
        {
          box: await boxOf(page, `[data-testid="project-group-${seededProjects[1].id}"]`),
          title: 'Federated Session Rows with OS Icons',
          desc: 'Projects with active or federated sessions rise to the top with crisp single-line OS badges showing where tasks run.'
        },
        {
          box: await boxOf(page, '[data-testid="toggle-empty-projects-btn"]'),
          title: 'Collapsible Empty Projects Group',
          desc: 'Projects with zero sessions stay collapsed at the bottom by default to keep the home screen focused.'
        }
      ]
    });

    // STEP 10: Federated session live header, inline queue banner, and Queue Sheet with OS badges (also verified at 320px)
    await page.locator(`[data-testid="session-row-${macSes.id}"] .session-row-main`).click();
    await page.waitForSelector('[data-testid="session-header-host-badge"]');
    await page.waitForSelector('[data-testid="queue-banner-host-badge"]');
    await page.waitForTimeout(200);
    await auditDesign(page, 'milo-federated-session-390-dark', true);
    await page.setViewportSize({ width: 320, height: 667 });
    await page.waitForTimeout(120);
    await auditDesign(page, 'milo-federated-session-320-dark', true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(120);

    await page.click('[data-testid="inline-queue-btn"]');
    await page.waitForSelector('[data-testid="queue-panel"]');
    await page.waitForTimeout(220);
    await auditDesign(page, 'milo-federated-queue-390-dark', true);
    await page.setViewportSize({ width: 320, height: 667 });
    await page.waitForTimeout(120);
    await auditDesign(page, 'milo-federated-queue-320-dark', true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);

    const shot10 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-10-federation-hosts.png'),
      kicker: 'STEP 10 / FEDERATION EXECUTION TARGETS',
      title: 'Execution Host Badges and OS Icons Across Queue, Header, and Home',
      subtitle: 'Distinguish Local Cloud VM runs from delegated macOS, Windows, and Linux jobs',
      screenshotBuf: shot10,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="inline-queue-sheet"] [data-testid="federation-summary-bar"]'),
          title: 'Connected Nodes and Delegated Load',
          desc: 'Inspect online peers and active/queued federated work directly inside the queue sheet without leaving your session.'
        },
        {
          box: await boxOf(page, `[data-testid="queue-host-${fedRunTask.id}"]`),
          title: 'Active Federated Execution Badge',
          desc: 'Inverted monochrome pill with native OS icon (Apple, Windows, Ubuntu, or Cloud) highlights tasks running on an external node.'
        },
        {
          box: await boxOf(page, '[data-testid="queue-queued-list"] [data-execution-target="federated"]', 0),
          title: 'Per-Task Queued OS & Node Badges',
          desc: 'Every queued item carries a non-wrapping OS badge while you drag handles to reorder priority on mobile or desktop.'
        }
      ]
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    await page.click('[aria-label="Back to sessions"]');
    await page.waitForSelector('[data-testid="sessions-home"]');
    await page.waitForTimeout(150);

    // STEP 9: Token Usage and Estimated Cost Analytics Sheet
    await page.click('[data-testid="usage-btn"]');
    await page.waitForSelector('[data-testid="usage-pie-chart"]');
    await page.click('[data-testid="usage-item-toggle-gemini-4-neon"]');
    await page.waitForSelector('[data-testid="usage-item-detail-gemini-4-neon"]');
    await page.evaluate(() => {
      const panel = document.querySelector('.wu-sheet-panel');
      const totals = document.querySelector('[data-testid="usage-totals"]');
      const detail = document.querySelector('[data-testid="usage-item-detail-gemini-4-neon"]');
      if (panel && totals && detail) {
        const pr = panel.getBoundingClientRect();
        const dr = detail.getBoundingClientRect();
        const tr = totals.getBoundingClientRect();
        if (dr.bottom > pr.bottom - 8) {
          const maxShift = Math.max(0, tr.top - (pr.top + 8));
          const needed = dr.bottom - (pr.bottom - 8);
          panel.scrollTop += Math.min(needed, maxShift);
        }
        const trAfter = totals.getBoundingClientRect();
        if (trAfter.top < pr.top + 6) {
          panel.scrollTop = Math.max(0, panel.scrollTop - (pr.top + 6 - trAfter.top));
        }
      }
    });
    await page.waitForTimeout(250);
    await auditDesign(page, 'milo-usage-cost');
    const shot9 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-09-usage-cost-pie.png'),
      kicker: 'STEP 09 / TOKEN USAGE AND COST ANALYTICS',
      title: 'Token Usage, Estimated API Cost, Pie Chart, and Expandable Breakdown',
      subtitle: 'Live usageMetadata aggregation across models, projects, and sessions',
      screenshotBuf: shot9,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="usage-totals"]'),
          title: 'Total Tokens and Estimated API Spend',
          desc: 'Review aggregate tokens and estimated API key billing across 24h, 7d, 30d, or All time ranges and All, API Key, or OAuth filters.'
        },
        {
          box: await boxOf(page, '[data-testid="usage-pie-chart"]'),
          title: 'Share Donut Chart and Interactive Legend',
          desc: 'Inspect token or cost share percentages by model, project, or session in a flat SVG chart; tap any legend item to expand its row.'
        },
        {
          box: await boxOf(page, '[data-testid="usage-toggle-all-btn"]'),
          title: 'Expand All or Collapse All',
          desc: 'Toggle detailed breakdowns for every item simultaneously or collapse back to a compact summary list.'
        },
        {
          box: await boxOf(page, '[data-testid="usage-item-detail-gemini-4-neon"]'),
          title: 'Per-Item Collapsible Detail View',
          desc: 'Expand any individual model, project, or session to inspect input, output, thinking, cached tokens, turn counts, and per-1M pricing.'
        }
      ]
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // STEP 2: Expand empty projects -> click '+' on last project -> verify auto-select AND auto-scroll
    await page.click('[data-testid="toggle-empty-projects-btn"]');
    await page.waitForSelector('[data-testid="empty-projects-list"]');
    const lastProj = seededProjects[seededProjects.length - 1];
    await page.locator(`[data-testid="project-group-${lastProj.id}"]`).scrollIntoViewIfNeeded();
    await page.click(`[aria-label="New session in ${lastProj.name}"]`);
    await page.waitForSelector('[data-testid="new-session-sheet"]');
    await page.waitForTimeout(250);
    const scrollCheck = await page.evaluate((pid) => {
      const list = document.querySelector('[data-testid="project-option-list"]');
      const item = document.querySelector(`[data-testid="select-project-${pid}"]`);
      const lr = list.getBoundingClientRect();
      const ir = item.getBoundingClientRect();
      return {
        scrollTop: list.scrollTop,
        visibleInList: ir.top >= lr.top - 4 && ir.bottom <= lr.bottom + 4
      };
    }, lastProj.id);
    assert.ok(scrollCheck.scrollTop > 0, `Expected project list to auto-scroll, got scrollTop=${scrollCheck.scrollTop}`);
    assert.equal(scrollCheck.visibleInList, true, 'Auto-selected project must be visible inside scroll viewport');

    await auditDesign(page, 'milo-new-session-autoscroll');
    const shot2 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-02-new-session-autoscroll.png'),
      kicker: 'STEP 02 / NEW SESSION AND AUTO-SCROLL',
      title: 'Auto-Selected and Auto-Scrolled Project Picker',
      subtitle: 'Selected projects scroll into view immediately after tapping + or adding a project',
      screenshotBuf: shot2,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="add-project-inline-btn"]'),
          title: 'Add Project Inline',
          desc: 'Pick a workspace folder to create a new project; Milo automatically selects it and scrolls the option list directly to the new entry.'
        },
        {
          box: await boxOf(page, `[data-testid="select-project-${lastProj.id}"]`),
          title: 'Automatic Selection and Scroll Focus',
          desc: 'Clicking + on any lower project in the list scrolls the picker viewport straight to the selected project so you never hunt for it.'
        },
        {
          box: await boxOf(page, '[data-testid="selected-project-summary"]'),
          title: 'Active Selection Summary Bar',
          desc: 'Always shows the currently selected scope (General or project name and path) regardless of list scroll position.'
        },
        {
          box: await boxOf(page, '[data-testid="start-session-btn"]'),
          title: 'Start Session',
          desc: 'Leave the title blank to auto-name from your first prompt, or start a General chat immediately when no project is chosen.'
        }
      ]
    });
    await page.keyboard.press('Escape');

    // STEP 3: Open Core Server session -> send prompt -> expand Think Fold + open Effort slider
    await page.locator(`[data-testid="session-row-${coreSes.id}"] .session-row-main`).click();
    await page.waitForSelector('[data-testid="agent-stream"]');
    await page.fill('textarea[aria-label="Message input"]', 'Audit server routing and 2FA security');
    await page.click('[aria-label="Send"]');
    await page.waitForSelector('[data-testid="llm-file-link"]', { timeout: 10000 });
    await page.locator('[data-testid="think-fold"] .think-toggle').first().click();
    await page.waitForSelector('[data-testid="think-body"]');
    await page.click('[data-testid="effort-trigger-btn"]');
    await page.waitForSelector('[data-testid="effort-slider"]');
    await page.waitForTimeout(250);
    await auditDesign(page, 'milo-chat-stream');
    const shot3 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-03-chat-stream-controls.png'),
      kicker: 'STEP 03 / CHAT, THINK TRACE, AND EFFORT',
      title: 'Live Think Trace, Workspace File Links, and Effort Slider',
      subtitle: 'Inspect reasoning steps, open cited files, and tune reasoning effort',
      screenshotBuf: shot3,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="think-fold"]'),
          title: 'Collapsible Live Think and Tool Trace',
          desc: 'Expand or fold live reasoning notes and workspace tool calls (read_file, edit_file, run_command) as the agent works.'
        },
        {
          box: await boxOf(page, '[data-testid="llm-file-link"]'),
          title: 'Clickable Workspace File Links',
          desc: 'Tap any workspace:// file reference inside a response to jump directly into the CodeMirror editor or media viewer.'
        },
        {
          box: await boxOf(page, '[data-testid="effort-slider"]'),
          title: 'Per-Model Reasoning Effort Slider',
          desc: 'Adjust reasoning intensity across supported levels (Low through Max); Milo remembers your last effort choice per model.'
        },
        {
          box: await boxOf(page, '[data-testid="inline-queue-btn"]'),
          title: 'Inline Task Queue and Live Steer',
          desc: 'Queue follow-up prompts while a turn runs or steer an active task mid-execution without losing session context.'
        }
      ]
    });

    // STEP 4: Click file link -> Code Editor
    await page.click('[data-testid="llm-file-link"]');
    await page.waitForSelector('[data-testid="code-editor"]');
    await page.waitForTimeout(250);
    await auditDesign(page, 'milo-code-editor');
    const shot4 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-04-explorer-editor.png'),
      kicker: 'STEP 04 / WORKSPACE EXPLORER AND EDITOR',
      title: 'Sandboxed File Explorer and CodeMirror 6 Editor',
      subtitle: 'Inspect, edit, and save code directly from mobile or desktop',
      screenshotBuf: shot4,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="code-editor"]'),
          title: 'Syntax-Highlighted Code Editor',
          desc: 'Edit and save Up, TypeScript, Go, Rust, Python, and LLVM IR files with mobile-friendly touch scrolling and line numbers.'
        },
        {
          box: await boxOf(page, '[data-testid="host-actions-btn"]'),
          title: 'External Host Action Queue',
          desc: 'Review operator tasks outside the sandbox (IAM, DNS, local deploys) with copy-ready commands and completion tracking.'
        },
        {
          box: await boxOf(page, '[aria-label="Agent and security settings"]'),
          title: 'Quick Security and Agent Settings',
          desc: 'Open the top-right settings sheet from any tab to manage 2FA, parallel session concurrency, push alerts, and theme.'
        }
      ]
    });

    // STEP 5: Open Settings -> scroll to Two-Factor Auth -> Start Setup -> QR + KeePass URI
    await page.click('[aria-label="Agent and security settings"]');
    await page.waitForSelector('[data-testid="twofa-settings-section"]');
    await page.locator('[data-testid="twofa-settings-section"]').scrollIntoViewIfNeeded();
    await page.click('text=KeePassXC / KeePass');
    await page.click('[data-testid="twofa-start-setup-btn"]');
    await page.waitForSelector('[data-testid="twofa-enrollment"]');
    await page.locator('[data-testid="twofa-enrollment"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    await auditDesign(page, 'milo-settings-2fa-setup');
    const shot5 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-05-settings-2fa-setup.png'),
      kicker: 'STEP 05 / OPTIONAL 2FA SETUP (SETTINGS)',
      title: 'Top-Right Settings: Optional Two-Factor Enrollment',
      subtitle: 'Scan QR in Google Authenticator or copy otpauth URI into KeePassXC',
      screenshotBuf: shot5,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '.twofa-qr-img'),
          title: 'Locally Rendered TOTP QR Code',
          desc: 'Scan with Google Authenticator or KeePassDX. QR SVGs are generated locally on the daemon with zero external API calls.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-copy-uri-btn"]'),
          title: 'One-Click KeePassXC URI Copy',
          desc: 'Copy the standard otpauth:// URI or Base32 secret directly into KeePassXC or KeePass TOTP fields.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-confirm-input"]'),
          title: 'Live 6-Digit Verification Handshake',
          desc: 'Enter the current 6-digit code from your authenticator app to confirm enrollment before 2FA enforcement turns on.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-confirm-btn"]'),
          title: 'Enable 2FA and Issue 10 Recovery Codes',
          desc: 'Confirmation activates TOTP protection immediately and displays 10 single-use recovery codes once for offline backup.'
        }
      ]
    });

    // STEP 6: Enter real live TOTP code -> Confirm -> Capture 10 Recovery Codes
    const rawSecret = (await page.locator('[data-testid="twofa-manual-secret"]').innerText()).replace(/\s+/g, '');
    const liveTotp = generateTotp(rawSecret);
    await page.fill('[data-testid="twofa-confirm-input"]', liveTotp);
    await page.click('[data-testid="twofa-confirm-btn"]');
    await page.waitForSelector('[data-testid="twofa-recovery-panel"]');
    await page.locator('[data-testid="twofa-recovery-panel"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    await auditDesign(page, 'milo-2fa-recovery-codes');
    const recoveryCodesText = await page.locator('[data-testid="twofa-recovery-codes"] .twofa-code-cell').allInnerTexts();
    assert.equal(recoveryCodesText.length, 10, 'Expected 10 recovery codes');
    const shot6 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-06-2fa-recovery-codes.png'),
      kicker: 'STEP 06 / ONE-TIME RECOVERY CODES',
      title: 'Store 10 Single-Use Recovery Codes Safely (Shown Once)',
      subtitle: 'Stored as salted scrypt hashes on the server with no plaintext retrieval',
      screenshotBuf: shot6,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="twofa-recovery-codes"]'),
          title: '10 High-Entropy Single-Use Codes',
          desc: 'Each 64-bit code is hashed with a unique salt via scrypt. Use any unused code once if your authenticator device is lost.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-copy-codes-btn"]'),
          title: 'Copy All Codes',
          desc: 'Copy all 10 codes in one tap to paste into a KeePassXC secure note or encrypted vault.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-download-codes-btn"]'),
          title: 'Download Offline Backup File',
          desc: 'Save milo-2fa-recovery-codes.txt locally to encrypted offline storage.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-ack-codes-btn"]'),
          title: 'Confirm Backup Complete',
          desc: 'Dismisses plaintext codes from the screen permanently; regenerate a fresh set later after verifying a live TOTP code.'
        }
      ]
    });

    // STEP 7: Clear client 2FA session cookie/token -> reload -> Live TwoFactorGate in Recovery Mode
    await page.click('[data-testid="twofa-ack-codes-btn"]');
    await context.clearCookies();
    await page.evaluate(() => {
      localStorage.removeItem('milo_2fa_token_v1');
      sessionStorage.removeItem('milo_2fa_token_v1');
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="twofa-gate"]');
    await page.click('[data-testid="twofa-gate-toggle-recovery"]');
    await page.fill('[data-testid="twofa-gate-input"]', recoveryCodesText[0]);
    await page.waitForTimeout(200);
    await auditDesign(page, 'milo-2fa-gate');
    const shot7 = await page.screenshot();
    await renderAnnotatedShot(browser, {
      outPath: path.join(outDir, 'guide-07-2fa-gate-recovery.png'),
      kicker: 'STEP 07 / 2FA VERIFICATION AND RECOVERY GATE',
      title: '2FA Verification Gate and Lost-Device Recovery',
      subtitle: 'Exponential lockout after 5 failures plus single-use recovery code reset',
      screenshotBuf: shot7,
      shotWidth: 390,
      shotHeight: 844,
      callouts: [
        {
          box: await boxOf(page, '[data-testid="twofa-gate-input"]'),
          title: '6-Digit TOTP or 16-Char Recovery Code',
          desc: 'Enter a 6-digit code from Google Authenticator or KeePass, or switch to recovery mode to enter a 16-character backup code.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-gate-submit-btn"]'),
          title: 'Sign In With Single-Use Recovery Code',
          desc: 'Consumes one recovery code immediately (non-reusable) and issues a 12-hour certificate-bound 2FA session.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-gate-reset-btn"]'),
          title: 'Reset Lost 2FA and Re-Enroll',
          desc: 'If your authenticator is permanently lost, consume one recovery code to disable 2FA safely and re-enroll a new device in Settings.'
        },
        {
          box: await boxOf(page, '[data-testid="twofa-gate-toggle-recovery"]'),
          title: 'Switch TOTP and Recovery Modes',
          desc: 'Toggle between standard TOTP and recovery mode anytime. If both are lost, only local server CLI break-glass reset can disable 2FA.'
        }
      ]
    });

    await page.click('[data-testid="twofa-gate-reset-btn"]');
    await page.waitForSelector('[data-testid="settings-sheet"]', { timeout: 5000 });
    console.log('Verified live Milo 2FA recovery reset end-to-end!');

    // STEP 8: Local MCP repo add and project auto-sync workflow diagram
    await renderDiagramCard(browser, {
      outPath: path.join(outDir, 'guide-08-mcp-repo-project-sync.png'),
      kicker: 'STEP 08 / MILO LOCAL MCP AUTOMATION',
      title: 'Local MCP Repository Cloning and Project Auto-Sync Workflow',
      subtitle: 'Manage remote workspaces automatically from Claude Code, Codex, Gemini, or Cursor',
      steps: [
        {
          title: 'Clone Repo and Auto-Register',
          desc: 'Pass owner/repo shorthand or an HTTPS/SSH Git URL to clone into repos/ and register a Milo project automatically.',
          code: 'workspace_add_repo({ url: "KennethanCeyer/upcom", autoAddProject: true })'
        },
        {
          title: 'Bulk Sync Existing Repos',
          desc: 'Scan repos/ for Git repositories and register every untracked repository as a Milo project in one call.',
          code: 'project_auto_sync({ scanDir: "repos", maxDepth: 2 })'
        },
        {
          title: 'Idempotent Project Add',
          desc: 'Register a specific workspace directory as a project. Existing directories return cleanly without duplicates.',
          code: 'project_add({ directory: "repos/milo", createIfMissing: false })'
        },
        {
          title: 'Create General or Project Chat',
          desc: 'Omit projectId for a top-level General session or pass a project directory; mobile UI updates immediately via SSE.',
          code: 'session_create({ title: "Pre-release audit" })'
        }
      ],
      terminalLines: [
        '# 1) Call local Milo MCP tools from Claude Code, Codex, Gemini, or Cursor',
        '> "Clone KennethanCeyer/upcom and auto-sync all projects under repos/"',
        '',
        '-> tools/call workspace_add_repo { "url": "KennethanCeyer/upcom", "autoAddProject": true }',
        '   { "ok": true, "action": "cloned", "directory": "repos/upcom", "projectCreated": true }',
        '',
        '-> tools/call project_auto_sync { "scanDir": "repos", "maxDepth": 2 }',
        '   { "scanDir": "repos", "scannedCount": 14, "added": [ ... ], "existing": [ ... ] }',
        '',
        '-> SSE sessions_updated broadcast -> Milo Web and Mobile project list refreshes immediately'
      ]
    });
  } finally {
    await context.close();
    await new Promise((r) => proxyServer.close(() => r()));
    await daemonServer.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function runUpcomAndUppedLiveCapture(browser) {
  const upcomBin = fs.existsSync('/tmp/upcom-test-bin') ? '/tmp/upcom-test-bin' : '/tmp/upcom-check';
  assert.ok(fs.existsSync(upcomBin), 'Expected compiled upcom binary at /tmp/upcom-test-bin or /tmp/upcom-check');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'upcom-guide-2fa-'));
  const env = { ...process.env, UPCOM_HOME: tmpHome };
  try {
    execFileSync(upcomBin, ['2fa', 'setup', '--account', 'studio-mac', '--label', 'KeePassXC'], {
      env,
      encoding: 'utf8'
    });
    const totpJson = JSON.parse(fs.readFileSync(path.join(tmpHome, 'totp.json'), 'utf8'));
    const confirmCode = generateTotp(totpJson.pendingSecret);
    execFileSync(upcomBin, ['2fa', 'confirm', confirmCode], { env, encoding: 'utf8' });

    const hostProc = spawn(upcomBin, ['host', '--name', 'studio-mac', '--ip', '127.0.0.1', '--bind', '127.0.0.1', '--2fa'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let webUrl = '';
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('upcom host startup timeout: ' + buf)), 8000);
      hostProc.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = /(http:\/\/127\.0\.0\.1:\d+\/#code=[A-Z0-9-]+)/i.exec(buf);
        if (m) {
          webUrl = m[1];
          clearTimeout(timer);
          resolve();
        }
      });
      hostProc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`upcom host exited early (${code}): ${buf}`));
      });
    });

    const ctx = await browser.newContext({
      viewport: { width: 390, height: 760 },
      deviceScaleFactor: 2,
      colorScheme: 'dark',
      locale: 'en-US'
    });
    const page = await ctx.newPage();
    try {
      await page.goto(webUrl, { waitUntil: 'networkidle' });
      await page.waitForSelector('#totpInput', { timeout: 5000 });
      await page.fill('#nameInput', 'iphone-safari');
      await page.waitForTimeout(200);
      await auditDesign(page, 'upcom-2fa-web');
      const shotUpcom = await page.screenshot();
      await renderAnnotatedShot(browser, {
        outPath: path.join(upcomOutDir, 'upcom-2fa-web-flow.png'),
        kicker: 'UPCOM OPTIONAL 2FA / MOBILE WEB BRIDGE',
        title: 'Upcom Mobile Web UI Two-Factor Verification',
        subtitle: 'Join code plus Google Authenticator or KeePassXC TOTP when 2FA is enabled',
        screenshotBuf: shotUpcom,
        shotWidth: 390,
        shotHeight: 760,
        callouts: [
          {
            box: await boxOf(page, '#codeInput'),
            title: 'Factor 1: Fragment Join Code',
            desc: 'Populated locally from the URL #code= fragment so the E2EE room key is never exposed in HTTP paths or server logs.'
          },
          {
            box: await boxOf(page, '#nameInput'),
            title: 'Peer Device Handle',
            desc: 'Set a unique device handle (@iphone-safari) displayed to every peer in the encrypted session.'
          },
          {
            box: await boxOf(page, '#totpInput'),
            title: 'Factor 2: 6-Digit TOTP or Recovery Code',
            desc: 'When host 2FA is enabled, clients must supply a 6-digit TOTP from Google Authenticator or KeePassXC, or a 16-char recovery code.'
          },
          {
            box: await boxOf(page, '#joinBtn'),
            title: 'Constant-Time Check and Brute-Force Lockout',
            desc: 'Rejects replayed TOTP steps and enforces HTTP 429 exponential lockout after 5 consecutive failed attempts.'
          }
        ]
      });
    } finally {
      await ctx.close();
      hostProc.kill('SIGTERM');
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  await renderDiagramCard(browser, {
    outPath: path.join(uppedOutDir, 'upped-2fa-security-flow.png'),
    kicker: 'UPPED OPTIONAL 2FA / ZERO-TRUST CERT AND AUDIT',
    title: 'Upped Optional 2FA Setup, Cert Operation Gating, and Hash-Chained Audit',
    subtitle: 'Google Authenticator or KeePassXC TOTP, single-use recovery codes, and SHA-256 audit log',
    steps: [
      {
        title: 'Enroll 2FA and otpauth URI',
        desc: 'Generates a 160-bit CSPRNG secret and prints a standard otpauth URI for Google Authenticator or KeePassXC. totp.json is 0600 and gitignored.',
        code: 'upped 2fa setup --label KeePassXC'
      },
      {
        title: 'Confirm 6-Digit Code and Backup',
        desc: 'Verifies a live 6-digit TOTP before enabling and prints 10 single-use recovery codes hashed with 2048-round salted HMAC-SHA256.',
        code: 'upped 2fa confirm 123456'
      },
      {
        title: 'Gate Sensitive Cert Operations',
        desc: 'Once enabled, cert share, revoke, rotate, and lockdown require --totp or UPPED_TOTP_CODE verification automatically.',
        code: 'upped cert revoke prod-client --totp 654321'
      },
      {
        title: 'Recover and Verify Audit Chain',
        desc: 'Recover lost devices via a single-use code (recover --disable) or local break-glass reset, with every event logged to the SHA-256 chain.',
        code: 'upped 2fa recover XXXX-XXXX-XXXX-XXXX --disable\nupped cert audit verify'
      }
    ],
    terminalLines: [
      '$ upped 2fa setup --account dev-laptop --label KeePassXC',
      '  secret   JBSW Y3DP EHPK 3PXP ...',
      '  otpauth  otpauth://totp/upped:dev-laptop?secret=...&issuer=upped&algorithm=SHA1&digits=6&period=30',
      '',
      '$ upped 2fa confirm 482913',
      '  OK  2FA enabled (KeePassXC)  |  10 single-use recovery codes printed once only',
      '',
      '$ upped cert share prod-client --pass "one-time" --totp 917204',
      '  OK  2FA verified (totp) -> E2EE cert transfer session opened',
      '',
      '$ upped cert audit verify',
      '  OK  SHA-256 hash chain verified (2fa_enabled, 2fa_verify_ok intact)'
    ]
  });
}

const browser = await chromium.launch({ headless: true });
try {
  await runMiloLiveCapture(browser);
  if (fs.existsSync('/tmp/upcom-test-bin') || fs.existsSync('/tmp/upcom-check')) {
    await runUpcomAndUppedLiveCapture(browser);
  }
  console.log('ALL LIVE E2E VERIFICATIONS AND ANNOTATED SCREENSHOTS SUCCEEDED!');
} finally {
  await browser.close();
}
