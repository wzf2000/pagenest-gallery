#!/usr/bin/env node
// Wave I Playwright browser E2E verification:
// 1. Owner creates a share link with allow_proofing + proofing_max_picks on an album;
//    /shares renders inline SVG 30-day sparkline (.pg-share-sparkline).
// 2. Visitor opens /s/:token in a separate context, picks image (♥), rates 5★, saves retouch note,
//    reloads page, and confirms state persists via signed HttpOnly cookie.
// 3. Owner opens Proofing Review Drawer in /shares and confirms pick, rating, and note appear.
// 4. Owner switches to Drop Links tab, creates /drop/:token; visitor opens /drop/:token in a fresh
//    context (verifying zero existing album images leaked) and uploads 1 image successfully.
// 5. Light/Dark & 1440/390 overflow checks, 0 pageErrors/consoleErrors/cspErrors/httpErrors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv39-'));
const runtimeDir = join(scratch, 'runtime');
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
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}
async function assertNoOverflow(page, label) {
  const box = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(box.scrollWidth <= box.width, `${label}: overflow ${box.scrollWidth} > ${box.width}`);
}
async function checkResponsiveThemes(page, label) {
  for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((next) => {
        localStorage.setItem('gallery-theme', next);
        document.documentElement.dataset.theme = next;
      }, theme);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await assertNoOverflow(page, `${label} ${vp.width} ${theme}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => {
    localStorage.setItem('gallery-theme', 'light');
    document.documentElement.dataset.theme = 'light';
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(await readFile(join(runtimeDir, 'fixture.json'), 'utf8'));

  const dropSamplePng = join(scratch, 'drop-sample.png');
  execFileSync(phpBin, [
    '-r',
    '$im=imagecreatetruecolor(120,90);imagefill($im,0,0,imagecolorallocate($im,47,111,78));imagepng($im,$argv[1]);imagedestroy($im);',
    dropSamplePng,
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
  const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const ownerPage = await ownerCtx.newPage();
  attachObservers(ownerPage);

  let shareUrl = '';
  let shareId = '';
  let dropUrl = '';
  let albumId = fixtureMeta.primary_album_id;

  await record('Owner creates proofing share on album and checks /shares sparkline', async () => {
    await ownerPage.goto(`${base}/login`);
    await settled(ownerPage, '#auth-form');
    await ownerPage.locator('#auth-username').fill(fixtureMeta.username);
    await ownerPage.locator('#auth-password').fill(fixtureMeta.password);
    await ownerPage.locator('#auth-submit').click();
    await waitUntil(() => new URL(ownerPage.url()).pathname !== '/login', 'login redirect');

    await ownerPage.goto(`${base}/album/${albumId}`);
    await settled(ownerPage, '#album-share-links');
    await ownerPage.locator('#album-share-links').click();
    await settled(ownerPage, '#share-manager-dialog[open] #share-create-form');
    await ownerPage.locator('#share-label').fill('Wave I Proofing Set');
    await ownerPage.locator('#share-allow-proofing').check();
    await ownerPage.locator('#share-proofing-max').fill('3');
    await ownerPage.locator('#share-create-form button[type="submit"]').click();
    await ownerPage.locator('#share-created-banner:not([hidden])').waitFor({ timeout: 10000 });
    shareUrl = await ownerPage.locator('#share-created-banner input').inputValue();
    assert.ok(shareUrl.includes('/s/'), `Expected share URL, got: ${shareUrl}`);

    await ownerPage.goto(`${base}/shares`);
    await settled(ownerPage, '.pg-share-sparkline');
    const sparkCount = await ownerPage.locator('.pg-share-sparkline').count();
    assert.ok(sparkCount >= 1, 'Expected inline SVG sparkline on /shares');
    shareId = await ownerPage.locator('.pg-share-card').first().getAttribute('data-share-id');
    assert.ok(shareId, 'Expected share card ID');
    await checkResponsiveThemes(ownerPage, 'shares-overview');
  });

  const visitorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const visitorPage = await visitorCtx.newPage();
  attachObservers(visitorPage);

  await record('Visitor picks, rates 5★, comments, reloads /s/:token and confirms persistence', async () => {
    await visitorPage.goto(shareUrl);
    await settled(visitorPage, '#share-proofing-toolbar');
    await visitorPage.locator('#share-proofing-client-label').fill('Client E2E');
    const firstTile = visitorPage.locator('#share-album-grid .pg-share-tile').first();
    await firstTile.locator('.pg-proof-heart-btn').click();
    await waitUntil(async () => (await visitorPage.locator('#share-proofing-count').innerText()).includes('1 / 3'), 'pick counter 1 / 3');

    await firstTile.locator('.pg-proof-star[data-star="5"]').click();
    await waitUntil(async () => await firstTile.locator('.pg-proof-star[data-star="5"]').getAttribute('aria-pressed') === 'true', '5 star active');

    await firstTile.locator('.pg-proof-note-toggle').click();
    await firstTile.locator('.pg-proof-note-popover input').fill('Warm retouch please');
    await firstTile.locator('.pg-proof-note-actions button.primary').click();
    await waitUntil(async () => (await firstTile.locator('.pg-proof-note-toggle').innerText()).includes('已备注'), 'note saved');

    await checkResponsiveThemes(visitorPage, 'share-proofing-visitor');

    await visitorPage.reload();
    await settled(visitorPage, '#share-proofing-toolbar');
    assert.ok((await visitorPage.locator('#share-proofing-count').innerText()).includes('1 / 3'), 'pick persisted across reload');
    assert.equal(await visitorPage.locator('#share-proofing-client-label').inputValue(), 'Client E2E');
  });

  await record('Owner reviews picks in Proofing Review Drawer on /shares', async () => {
    await ownerPage.reload();
    await settled(ownerPage, '.pg-share-card button[data-action="review-proofing"]');
    await ownerPage.locator('.pg-share-card button[data-action="review-proofing"]').first().click();
    await settled(ownerPage, '#proofing-review-dialog[open] .pg-proof-item');
    const drawerText = await ownerPage.locator('#proofing-review-dialog').innerText();
    assert.ok(drawerText.includes('Client E2E'), `Expected client label in drawer: ${drawerText}`);
    assert.ok(drawerText.includes('Warm retouch please'), `Expected comment in drawer: ${drawerText}`);
    assert.ok(drawerText.includes('★★★★★'), `Expected 5 stars in drawer: ${drawerText}`);
    await checkResponsiveThemes(ownerPage, 'proofing-review-drawer');
    await ownerPage.locator('#proofing-review-dialog .close-button').click();
  });

  await record('Owner switches to Drop Links tab and creates /drop/:token', async () => {
    await ownerPage.locator('#tab-drops').click();
    await settled(ownerPage, '#drop-create-form');
    await ownerPage.locator('#drop-title').fill('Event Guest Uploads');
    await ownerPage.locator('#drop-description').fill('Please share your original snaps');
    await ownerPage.locator('#drop-create-form button[type="submit"]').click();
    await settled(ownerPage, '.pg-drop-card');
    dropUrl = await ownerPage.locator('.pg-drop-card .pg-share-url-input').first().inputValue();
    assert.ok(dropUrl.includes('/drop/'), `Expected /drop/ URL, got: ${dropUrl}`);
    await checkResponsiveThemes(ownerPage, 'drops-owner-tab');
  });

  const dropGuestCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const dropGuestPage = await dropGuestCtx.newPage();
  attachObservers(dropGuestPage);

  await record('Guest opens /drop/:token (zero gallery leak) and uploads 1 image', async () => {
    await dropGuestPage.goto(dropUrl);
    await settled(dropGuestPage, '#drop-upload-card');
    assert.equal(await dropGuestPage.locator('.pg-share-tile, .image-card').count(), 0, 'Drop portal must not display existing album images');
    const topBarVisible = await dropGuestPage.locator('#top-bar').isVisible();
    assert.equal(topBarVisible, false, 'Drop portal must hide site navigation chrome');

    await dropGuestPage.locator('#drop-submitter-name').fill('Guest Photographer');
    await dropGuestPage.locator('#drop-file-input').setInputFiles([dropSamplePng]);
    await settled(dropGuestPage, '#drop-file-queue .pg-drop-queue-item');
    await dropGuestPage.locator('#drop-upload-btn').click();
    await settled(dropGuestPage, '#drop-receipt-list .pg-drop-receipt-item');
    const receiptText = await dropGuestPage.locator('#drop-receipt-list').innerText();
    assert.ok(receiptText.includes('待审核'), `Expected pending moderation status in receipt: ${receiptText}`);
    await checkResponsiveThemes(dropGuestPage, 'drop-guest-portal');
  });

  await visitorCtx.close();
  await dropGuestCtx.close();
  await ownerCtx.close();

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
