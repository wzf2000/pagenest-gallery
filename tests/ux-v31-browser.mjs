#!/usr/bin/env node
// Wave A Playwright browser E2E verification:
// - Pro Lightbox: universal filmstrip outside albums, zoom > 1.5x original swap request, live RGB histogram & color swatches, '?' shortcuts dialog
// - Keyboard-first gallery: j/k focus ring, x select, #bulk-edit-btn bulk tag modal
// - Visual Album Cover Picker (#album-cover-picker)
// - Personal self-service duplicate merge (/settings/storage .pg-self-dedupe-btn)
// - Guest album share page: #share-album-zip-btn & upgraded share lightbox zoom controls
// - 1440/390 Light & Dark zero overflow, 0 Page/Console/CSP/HTTP errors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const phpBin = process.env.PHP_BIN || 'php';

function isExecutable(file) {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}
function isReadableFile(file) {
  try { if (!statSync(file).isFile()) return false; accessSync(file, constants.R_OK); return true; } catch { return false; }
}
function resolvePlaywrightPath() {
  const explicit = process.env.PLAYWRIGHT_CORE_PATH;
  if (explicit) {
    if (isReadableFile(explicit)) return explicit;
    if (isReadableFile(join(explicit, 'index.mjs'))) return join(explicit, 'index.mjs');
  }
  for (const candidate of [
    join(root, 'node_modules/playwright-core/index.mjs'),
    '/opt/pagenest-performance/runtime/node_modules/playwright-core/index.mjs',
    '/usr/local/lib/node_modules/playwright-core/index.mjs',
  ]) {
    if (isReadableFile(candidate)) return candidate;
  }
  return createRequire(import.meta.url).resolve('playwright-core');
}
function findPlaywrightBrowser() {
  const explicit = process.env.BROWSER_BIN;
  if (explicit && isExecutable(explicit)) return explicit;
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache/ms-playwright'),
    join(homedir(), 'Library/Caches/ms-playwright'),
    '/root/.cache/ms-playwright',
  ].filter(Boolean);
  for (const cacheRoot of cacheRoots) {
    try {
      for (const entry of readdirSync(cacheRoot).sort().reverse()) {
        if (!entry.startsWith('chromium')) continue;
        for (const probe of [
          join(cacheRoot, entry, 'chrome-linux/headless_shell'),
          join(cacheRoot, entry, 'chrome-linux/chrome'),
          join(cacheRoot, entry, 'chrome-linux64/chrome'),
          join(cacheRoot, entry, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
          join(cacheRoot, entry, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        ]) {
          if (isExecutable(probe)) return probe;
        }
      }
    } catch {}
  }
  for (const c of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']) {
    if (isExecutable(c)) return c;
  }
  throw new Error('Chromium executable not found.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try { if (await fn()) return; } catch (error) { lastError = error; }
    await sleep(60);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}
async function freePort() {
  const server = createNetServer();
  await new Promise((res, rej) => server.listen(0, '127.0.0.1', res).once('error', rej));
  const { port } = server.address();
  await new Promise((res) => server.close(res));
  return port;
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv31-'));
const runtimeDir = join(scratch, 'runtime');
const assetsDir = join(scratch, 'assets');
await mkdir(assetsDir, { recursive: true });
let phpServer = null;
let browser = null;
let serverLog = '';
let currentStep = 'setup';
const checks = [];
const pageErrors = [];
const consoleErrors = [];
const cspErrors = [];
const httpErrors = [];

async function record(label, fn) {
  currentStep = label;
  console.log(`RUN: ${label}`);
  await fn();
  checks.push(label);
}
function attachObservers(target) {
  target.on('pageerror', (err) => pageErrors.push({ step: currentStep, message: err.message }));
  target.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to load|Refused to execute|Refused to apply|CSP/i.test(text)) cspErrors.push({ step: currentStep, message: text });
    else if (msg.type() === 'error') consoleErrors.push({ step: currentStep, message: text });
  });
  target.on('response', (res) => {
    if (res.status() >= 400) httpErrors.push({ step: currentStep, status: res.status(), path: new URL(res.url()).pathname });
  });
}
async function settled(page, selector) {
  if (selector) await page.locator(selector).first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => {
    const imgs = [...document.images].filter((img) => {
      if (img.closest('.image-failed')) return false;
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && !img.hidden;
    });
    return imgs.every((img) => img.complete && img.naturalWidth > 0);
  }, {}, { timeout: 25000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}
async function assertNoOverflow(page, label) {
  const box = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(box.scrollWidth <= box.width, `${label}: overflow ${box.scrollWidth} > ${box.width}`);
}
async function setTheme(page, theme) {
  await page.evaluate((next) => { localStorage.setItem('gallery-theme', next); document.documentElement.dataset.theme = next; }, theme);
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
}
async function checkResponsiveThemes(page, selector, label) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await settled(page, selector);
  await assertNoOverflow(page, `${label} 1440 light`);
  await setTheme(page, 'dark');
  await settled(page, selector);
  await assertNoOverflow(page, `${label} 1440 dark`);
  await page.setViewportSize({ width: 390, height: 844 });
  await settled(page, selector);
  await assertNoOverflow(page, `${label} 390 dark`);
  await setTheme(page, 'light');
  await settled(page, selector);
  await assertNoOverflow(page, `${label} 390 light`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await settled(page, selector);
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));

  const dupImgPath = join(assetsDir, 'dup-wavea.png');
  execFileSync(phpBin, [
    '-r',
    '$im=imagecreatetruecolor(1600,900);$c1=imagecolorallocate($im,45,92,70);$c2=imagecolorallocate($im,188,124,62);imagefill($im,0,0,$c1);imagefilledrectangle($im,200,150,900,700,$c2);imagepng($im,$argv[1]);imagedestroy($im);',
    dupImgPath,
  ]);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=20M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    { cwd: root, env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'split' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  phpServer.stdout.on('data', (c) => { serverLog += c; });
  phpServer.stderr.on('data', (c) => { serverLog += c; });
  await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  attachObservers(page);

  await record('Login as ux12_viewer', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');
  });

  await record('Pro Lightbox: universal filmstrip, zoom >1.5x original swap, RGB histogram & color swatches, ? shortcuts dialog', async () => {
    await page.goto(`${base}/explore/recent`);
    await settled(page, '#listing-grid .image-card');
    await page.locator('#listing-grid .image-card-link').first().click();
    await settled(page, '#listing-viewer[open] .viewer-page');

    // Universal filmstrip visible outside album context
    const thumbCount = await page.locator('#listing-viewer .viewer-thumbnails a').count();
    assert.ok(thumbCount > 1, `Expected universal filmstrip > 1 thumbs on /explore/recent, got ${thumbCount}`);

    // RGB histogram & dominant color swatches
    await waitUntil(async () => (await page.locator('#viewer-rgb-histogram svg path').count()) === 3, 'RGB histogram SVG paths');
    const swatchCount = await page.locator('#viewer-color-swatches .inspector-swatch-btn').count();
    assert.ok(swatchCount >= 1 && swatchCount <= 5, `Expected 1-5 swatches, got ${swatchCount}`);

    // Zoom past 1.5x triggers original swap request
    await page.keyboard.press('Space');
    await waitUntil(() => page.evaluate(() => {
      const img = document.querySelector('#listing-viewer img.media');
      return Boolean(img && (img.dataset.fullresRequested === '1' || img.dataset.fullresLoaded === '1'));
    }), 'zoom > 1.5x original resolution swap');
    await page.keyboard.press('0');

    // '?' opens shortcuts dialog above lightbox; Esc closes only shortcuts dialog
    await page.keyboard.press('?');
    await page.locator('#shortcuts-help-dialog[open]').waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#shortcuts-help-dialog[open]').count()) === 0, 'close shortcuts dialog');
    assert.equal(await page.locator('#listing-viewer[open]').count(), 1, 'Lightbox should remain open after closing shortcuts dialog');
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#listing-viewer[open]').count()) === 0, 'close lightbox');
  });

  await record('Upload duplicate pair, test gallery j/x/bulk-edit, album cover picker & /settings/storage self-dedupe', async () => {
    await page.goto(`${base}/mine`);
    await page.locator('#view').waitFor({ timeout: 15000 });

    // Upload the same 420x260 PNG twice with deduplicate=false via API using page cookies/CSRF
    const uploadedIds = await page.evaluate(async () => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const c = document.createElement('canvas');
      c.width = 420;
      c.height = 260;
      const g = c.getContext('2d');
      g.fillStyle = '#2d5c46';
      g.fillRect(0, 0, 420, 260);
      g.fillStyle = '#c48642';
      g.fillRect(40, 40, 220, 160);
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      const ids = [];
      for (const name of ['dup-ui-1.png', 'dup-ui-2.png']) {
        const fd = new FormData();
        fd.append('files[]', new File([blob], name, { type: 'image/png' }));
        fd.append('title', name);
        fd.append('visibility', 'private');
        fd.append('deduplicate', 'false');
        const res = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': session.csrf }, body: fd }).then((r) => r.json());
        ids.push(res.items[0].id);
      }
      return ids;
    });
    assert.equal(uploadedIds.length, 2);

    await page.reload();
    await settled(page, '#listing-grid .image-card');

    // Gallery keyboard navigation: j moves focus, x selects & opens bulk toolbar
    await page.keyboard.press('j');
    await waitUntil(async () => (await page.locator('.image-card.is-kbd-focused').count()) === 1, 'j focuses card');
    await page.keyboard.press('x');
    await settled(page, '#bulk-toolbar:not([hidden]) #bulk-edit-btn');
    await page.locator('#bulk-edit-btn').click();
    await settled(page, '#bulk-edit-dialog[open] #bulk-edit-tags');
    await page.locator('#bulk-edit-tags').fill('wavea-e2e');
    await page.locator('#bulk-edit-submit').click();
    await waitUntil(async () => (await page.locator('#bulk-edit-dialog[open]').count()) === 0, 'bulk edit applied');

    // Visual Album Cover Picker
    await page.goto(`${base}/album/${fixtureMeta.primary_album_id}`);
    await settled(page, '.album-actions button');
    await page.locator('.album-actions button', { hasText: '编辑' }).click();
    await settled(page, '#album-dialog[open] #album-cover-picker .album-cover-tile');
    const coverTiles = await page.locator('#album-cover-picker .album-cover-tile').count();
    assert.ok(coverTiles >= 2, `Expected >= 2 cover picker tiles, got ${coverTiles}`);
    await checkResponsiveThemes(page, '.album-page-header', 'album page');

    // Personal self-service dedupe on /settings/storage
    await page.goto(`${base}/settings/storage`);
    await settled(page, '#personal-dedupe-card .pg-self-dedupe-btn');
    await checkResponsiveThemes(page, '#personal-dedupe-card .pg-self-dedupe-btn', '/settings/storage');
    const beforeDedupeCount = await page.locator('#personal-dedupe-card .pg-self-dedupe-btn').count();
    await page.locator('#personal-dedupe-card .pg-self-dedupe-btn').first().click();
    await settled(page, 'dialog[open] .pg-confirm-submit, dialog[open] button.danger');
    await page.locator('dialog[open] button.danger').last().click();
    await waitUntil(async () => (await page.locator('#personal-dedupe-card .pg-self-dedupe-btn').count()) === beforeDedupeCount - 1, 'duplicate group merged');
  });

  await record('Guest album share page: #share-album-zip-btn & upgraded share lightbox zoom', async () => {
    const shareRes = await page.evaluate(async (albumId) => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      return fetch('/api/shares', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: JSON.stringify({ target_type: 'album', target_id: albumId, label: 'Wave A Zip Share', allow_download: true }),
      }).then((r) => r.json());
    }, fixtureMeta.primary_album_id);
    const shareUrl = shareRes.share.url || shareRes.share.share_url;
    assert.ok(shareUrl);

    const guestCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const guestPage = await guestCtx.newPage();
    attachObservers(guestPage);
    await guestPage.goto(shareUrl);
    await settled(guestPage, '#share-album-zip-btn');
    await checkResponsiveThemes(guestPage, '#share-album-zip-btn', 'album share visitor');

    // Open share lightbox & exercise zoom buttons + keyboard
    await guestPage.locator('#share-album-grid .image-card-link').first().click();
    await settled(guestPage, '#share-lightbox-dialog[open] #share-lb-zoom-in');
    await guestPage.locator('#share-lb-zoom-in').click();
    await waitUntil(async () => (await guestPage.locator('#share-lb-zoom-label').innerText()) !== '100%', 'share lightbox zoom in');
    await guestPage.keyboard.press('0');
    await waitUntil(async () => (await guestPage.locator('#share-lb-zoom-label').innerText()) === '100%', 'share lightbox zoom reset');
    await guestPage.keyboard.press('Escape');
    await waitUntil(async () => (await guestPage.locator('#share-lightbox-dialog[open]').count()) === 0, 'close share lightbox');
    await guestCtx.close();
  });

  assert.equal(pageErrors.length, 0, `pageErrors: ${JSON.stringify(pageErrors)}`);
  assert.equal(consoleErrors.length, 0, `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(cspErrors.length, 0, `cspErrors: ${JSON.stringify(cspErrors)}`);
  assert.equal(httpErrors.length, 0, `httpErrors: ${JSON.stringify(httpErrors)}`);

  console.log(JSON.stringify({ ok: true, checks, pageErrors: 0, consoleErrors: 0, cspErrors: 0, httpErrors: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, step: currentStep, message: error.message, pageErrors, consoleErrors, cspErrors, httpErrors, serverLogTail: serverLog.slice(-2000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
