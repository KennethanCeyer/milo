#!/usr/bin/env node
/**
 * Automated verification suite for milo.uplang.dev Docs Quality Overhaul v2:
 * - Static SSR output, sitemap, entity hygiene, asset integrity, chapter/snippet/output/related invariants
 * - Live Headless Chromium audit at 1440x900 (Desktop) and 375x812 (Mobile) in Light and Dark themes
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const ssrDir = path.join(rootDir, '.ssr');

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
  return null;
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      let filePath = path.join(distDir, urlPath === '/' ? 'index.html' : urlPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath) && !path.extname(filePath)) {
        const htmlFallback = path.join(distDir, urlPath, 'index.html');
        filePath = fs.existsSync(htmlFallback) ? htmlFallback : path.join(distDir, 'index.html');
      }
      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function runStaticChecks() {
  const docsMod = await import(pathToFileURL(path.join(ssrDir, 'data/docs.js')).href);
  const { DOC_CHAPTERS, DOC_GROUPS } = docsMod;
  assert.ok(DOC_CHAPTERS.length >= 16, `Expected >= 16 doc chapters, got ${DOC_CHAPTERS.length}`);
  assert.ok(DOC_GROUPS.length >= 4, `Expected >= 4 doc groups, got ${DOC_GROUPS.length}`);

  const sitemap = fs.readFileSync(path.join(distDir, 'sitemap.xml'), 'utf8');
  const slugs = new Set();
  let codeBlockCount = 0;
  let outputBlockCount = 0;
  let demoAssetCount = 0;
  let widgetCount = 0;

  for (const ch of DOC_CHAPTERS) {
    assert.ok(!slugs.has(ch.slug), `Duplicate chapter slug: ${ch.slug}`);
    slugs.add(ch.slug);
    assert.ok(DOC_GROUPS.includes(ch.group), `Unknown group "${ch.group}" on ${ch.slug}`);
    assert.ok(Array.isArray(ch.related) && ch.related.length >= 2 && ch.related.length <= 4, `${ch.slug} must have 2-4 related docs`);

    const htmlPath = path.join(distDir, 'docs', ch.slug, 'index.html');
    assert.ok(fs.existsSync(htmlPath), `Missing pre-rendered SSR HTML: ${htmlPath}`);
    const html = fs.readFileSync(htmlPath, 'utf8');
    const escapedTitle = ch.title.replaceAll('&', '&amp;');
    assert.ok(html.includes(ch.title) || html.includes(escapedTitle), `SSR HTML for ${ch.slug} missing title "${ch.title}"`);
    assert.ok(sitemap.includes(`/docs/${ch.slug}</loc>`), `sitemap.xml missing /docs/${ch.slug}`);

    for (const sec of ch.sections) {
      if (sec.code) {
        codeBlockCount++;
        if (sec.output) outputBlockCount++;
      }
      if (Array.isArray(sec.snippets)) {
        for (const s of sec.snippets) {
          codeBlockCount++;
          if (s.output) outputBlockCount++;
        }
      }
      if (sec.demo) {
        demoAssetCount += 2;
        assert.ok(fs.existsSync(path.join(distDir, sec.demo.light.replace(/^\//, ''))), `Missing asset: ${sec.demo.light}`);
        assert.ok(fs.existsSync(path.join(distDir, sec.demo.dark.replace(/^\//, ''))), `Missing asset: ${sec.demo.dark}`);
      }
      if (Array.isArray(sec.gallery)) {
        for (const g of sec.gallery) {
          demoAssetCount += 2;
          assert.ok(fs.existsSync(path.join(distDir, g.light.replace(/^\//, ''))), `Missing asset: ${g.light}`);
          assert.ok(fs.existsSync(path.join(distDir, g.dark.replace(/^\//, ''))), `Missing asset: ${g.dark}`);
        }
      }
      if (sec.widget) widgetCount++;
    }
  }

  for (const ch of DOC_CHAPTERS) {
    for (const rel of ch.related) {
      assert.ok(slugs.has(rel), `Chapter ${ch.slug} references missing related slug "${rel}"`);
      assert.notEqual(rel, ch.slug, `Chapter ${ch.slug} cannot link to itself in related`);
    }
  }

  assert.ok(codeBlockCount >= 18, `Expected >= 18 code snippets, got ${codeBlockCount}`);
  assert.ok(outputBlockCount >= 15, `Expected >= 15 paired output blocks, got ${outputBlockCount}`);
  assert.ok(demoAssetCount >= 12, `Expected >= 12 Light/Dark screenshot assets, got ${demoAssetCount}`);
  assert.ok(widgetCount >= 3, `Expected >= 3 embedded interactive widgets, got ${widgetCount}`);

  // Verify UpLight token inheritance (no legacy #8250df/#d2a8ff overrides in global.css)
  const globalCss = fs.readFileSync(path.join(rootDir, 'src/styles/global.css'), 'utf8');
  assert.ok(!globalCss.includes('--code-kw:'), 'global.css must inherit --code-kw from wrapup/styles.css UpLight');
  assert.ok(!globalCss.includes('--bg-code:'), 'global.css must inherit --bg-code from wrapup/styles.css UpLight');
  assert.ok(!/^\.tok-kw\s*\{/m.test(globalCss), 'global.css must inherit .tok-* classes from wrapup/styles.css UpLight');

  console.log(
    `[verify-docs] Static SSR PASS: ${DOC_CHAPTERS.length} chapters, ${DOC_GROUPS.length} groups, ${codeBlockCount} code blocks, ${outputBlockCount} paired outputs, ${demoAssetCount} screenshot refs, ${widgetCount} interactive widgets`
  );
  return DOC_CHAPTERS;
}

async function runBrowserChecks(chapters) {
  const pw = loadPlaywright();
  const exe = findChromiumExecutable();
  if (!pw || !exe) {
    console.log('[verify-docs] Playwright/Chromium not available in this environment; skipping headless browser audit.');
    return;
  }

  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await pw.chromium.launch({ headless: true, executablePath: exe });

  try {
    const viewports = [
      { name: 'desktop-1440', width: 1440, height: 900 },
      { name: 'mobile-375', width: 375, height: 812 }
    ];
    const allDocRoutes = chapters.map((c) => `/docs/${c.slug}`);

    for (const vp of viewports) {
      for (const theme of ['light', 'dark']) {
        const ctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          colorScheme: theme
        });
        const page = await ctx.newPage();
        const errors = [];
        const failed404 = [];
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
        });
        page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
        page.on('response', (res) => {
          if (res.status() >= 400) failed404.push(`${res.status()} ${res.url()}`);
        });

        for (const r of allDocRoutes) {
          await page.goto(`${baseUrl}${r}`, { waitUntil: 'networkidle' });
          await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
          await page.waitForTimeout(60);

          const audit = await page.evaluate(() => {
            const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
            const visibleImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
              const st = window.getComputedStyle(img);
              return st.display !== 'none' && st.visibility !== 'hidden';
            });
            const brokenImgs = visibleImgs
              .filter((img) => !img.complete || img.naturalWidth === 0)
              .map((img) => img.getAttribute('src'));
            const shadows = [];
            for (const el of Array.from(document.querySelectorAll('.docs-shell *'))) {
              const st = window.getComputedStyle(el);
              if (st.boxShadow && st.boxShadow !== 'none') shadows.push(`${el.tagName}.${el.className}`);
            }
            const text = document.body.innerText || '';
            const entity = /&(amp|lt|gt|quot);/.exec(text);
            const emoji = text.match(/\p{Extended_Pictographic}/u);
            const relatedCount = document.querySelectorAll('.docs-related-card').length;
            return {
              overflow,
              brokenImgs,
              shadows,
              entity: entity ? entity[0] : null,
              emoji: emoji ? emoji[0] : null,
              relatedCount
            };
          });

          assert.equal(audit.overflow, false, `[${vp.name}/${theme}${r}] horizontal overflow`);
          assert.equal(audit.brokenImgs.length, 0, `[${vp.name}/${theme}${r}] broken images: ${audit.brokenImgs.join(', ')}`);
          assert.equal(audit.shadows.length, 0, `[${vp.name}/${theme}${r}] drop shadows: ${audit.shadows.join(', ')}`);
          assert.equal(audit.entity, null, `[${vp.name}/${theme}${r}] literal HTML entity: ${audit.entity}`);
          assert.equal(audit.emoji, null, `[${vp.name}/${theme}${r}] emoji violation: ${audit.emoji}`);
          assert.ok(audit.relatedCount >= 2, `[${vp.name}/${theme}${r}] expected >= 2 related doc cards`);
        }

        // Interactive checks + UpLight computed token verification
        await page.goto(`${baseUrl}/docs/quick-start`, { waitUntil: 'networkidle' });
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        const uplightTokens = await page.evaluate(() => {
          const st = window.getComputedStyle(document.documentElement);
          return {
            codeKw: st.getPropertyValue('--code-kw').trim().toUpperCase(),
            bgCode: st.getPropertyValue('--bg-code').trim().toUpperCase(),
            ulSynKw: st.getPropertyValue('--ul-syn-keyword').trim().toUpperCase()
          };
        });
        assert.equal(
          uplightTokens.codeKw,
          theme === 'dark' ? '#6EB8FF' : '#1864CF',
          `[${vp.name}/${theme}] expected --code-kw to inherit UpLight, got ${uplightTokens.codeKw}`
        );
        assert.equal(
          uplightTokens.bgCode,
          theme === 'dark' ? '#0A0C10' : '#F3F4F6',
          `[${vp.name}/${theme}] expected --bg-code to inherit UpLight, got ${uplightTokens.bgCode}`
        );
        assert.equal(uplightTokens.codeKw, uplightTokens.ulSynKw);
        if (vp.width <= 768) {
          await page.click('.docs-mobile-toggle');
          await page.waitForSelector('#docs-mobile-drawer');
          await page.fill('#docs-mobile-drawer .docs-search-input', 'KTEX');
          const matches = await page.locator('#docs-mobile-drawer .docs-nav-btn').count();
          assert.equal(matches, 1, 'Mobile drawer search for KTEX should match 1 chapter');
          await page.keyboard.press('Escape');
          assert.equal(await page.locator('#docs-mobile-drawer').count(), 0, 'Escape should close mobile drawer');
        } else {
          await page.fill('.docs-sidebar .docs-search-input', 'Watchdog');
          const matches = await page.locator('.docs-sidebar .docs-nav-btn').count();
          assert.ok(matches >= 2, `Sidebar search for Watchdog should match >= 2 chapters (got ${matches})`);
          await page.fill('.docs-sidebar .docs-search-input', 'KTEX');
          const ktexMatches = await page.locator('.docs-sidebar .docs-nav-btn').count();
          assert.equal(ktexMatches, 1, 'Sidebar search for KTEX should match 1 chapter');
          await page.fill('.docs-sidebar .docs-search-input', '');
          const totalBtns = await page.locator('.docs-sidebar .docs-nav-btn').count();
          assert.equal(totalBtns, chapters.length, `Sidebar should show all ${chapters.length} chapters`);
        }

        // Lightbox check on quick-start screenshot
        await page.locator('.docs-demo-trigger').first().click();
        await page.waitForSelector('.docs-lightbox-panel');
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('.docs-lightbox-panel').count(), 0, 'Escape should close lightbox');

        // Related doc navigation check
        await page.locator('.docs-related-card').first().click();
        await page.waitForTimeout(100);
        assert.notEqual(new URL(page.url()).pathname, '/docs/quick-start', 'Clicking related doc should navigate');

        assert.equal(errors.length, 0, `[${vp.name}/${theme}] console/page errors: ${errors.join(' | ')}`);
        assert.equal(failed404.length, 0, `[${vp.name}/${theme}] HTTP >=400 responses: ${failed404.join(' | ')}`);
        await ctx.close();
      }
    }
    console.log('[verify-docs] Headless Chromium PASS (1440x900 & 375x812 x Light/Dark, 0 console/404/overflow/entity/image issues)');
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
}

async function main() {
  const chapters = await runStaticChecks();
  await runBrowserChecks(chapters);
}

main().catch((err) => {
  console.error('[verify-docs] FAIL:', err);
  process.exit(1);
});
