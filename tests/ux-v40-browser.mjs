#!/usr/bin/env node
// Wave J Playwright browser E2E verification:
// 1. Two independent browser contexts sign into the same account.
// 2. Context A opens /settings/sessions, confirms 2 active devices + Current badge,
//    checks light/dark & 1440/390 overflow, then clicks "Sign out all other devices".
// 3. Verifies list drops to 1 active device and Context B loses login state on reload.
// 4. Owner creates a tiled watermark share ('CLIENT PROOF') with allow_download=false on an album,
//    verifies watermark badge on /shares.
// 5. Visitor opens /s/:token, opens Lightbox, verifies watermarked /medium image loads (naturalWidth > 0)
//    and download buttons are hidden.
// 6. Verifies light/dark & 1440/390 viewports with 0 pageErrors/consoleErrors/cspErrors/httpErrors.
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv40-'));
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

async function login(page, base, username, password) {
  await page.goto(`${base}/login`);
  await settled(page, '#auth-form');
  await page.locator('#auth-username').fill(username);
  await page.locator('#auth-password').fill(password);
  await page.locator('#auth-submit').click();
  await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(await readFile(join(runtimeDir, 'fixture.json'), 'utf8'));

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

  const ctxA = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
  const ctxB = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
  });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  attachObservers(pageA);
  attachObservers(pageB);

  let shareUrl = '';
  const albumId = fixtureMeta.primary_album_id;

  await record('Two contexts sign in; /settings/sessions shows 2 devices and revokes other device', async () => {
    await login(pageA, base, fixtureMeta.username, fixtureMeta.password);
    await login(pageB, base, fixtureMeta.username, fixtureMeta.password);

    await pageB.goto(`${base}/settings/sessions`);
    await settled(pageB, '#sessions-list .pg-session-item');
    assert.equal(await pageB.locator('#sessions-list .pg-session-item').count(), 2, 'Context B should see 2 active devices');

    await pageA.goto(`${base}/settings/sessions`);
    await settled(pageA, '#sessions-list .pg-session-item');
    assert.equal(await pageA.locator('#sessions-list .pg-session-item').count(), 2, 'Context A should see 2 active devices');
    assert.equal(await pageA.locator('.pg-session-badge.is-current').count(), 1, 'Expected exactly 1 current device badge');
    await checkResponsiveThemes(pageA, 'settings-sessions-two-devices');

    await pageA.locator('#sessions-revoke-others-btn').click();
    await settled(pageA, '#pg-confirm-dialog[open]');
    await pageA.locator('#pg-confirm-submit').click();
    await waitUntil(async () => await pageA.locator('#sessions-list .pg-session-item').count() === 1, 'only 1 session remaining');
    assert.equal(await pageA.locator('#sessions-revoke-others-btn').isDisabled(), true, 'Revoke others button disabled when solo');

    // Context B reload must lose login state and redirect to /login without HTTP 4xx
    await pageB.reload();
    await waitUntil(() => new URL(pageB.url()).pathname === '/login', 'Context B redirected to /login after revocation');
  });

  await record('Owner creates tiled watermark share with download disabled and checks badge on /shares', async () => {
    await pageA.goto(`${base}/album/${albumId}`);
    await settled(pageA, '#album-share-links');
    await pageA.locator('#album-share-links').click();
    await settled(pageA, '#share-manager-dialog[open] #share-create-form');
    await pageA.locator('#share-label').fill('Wave J Watermarked Proof');
    await pageA.locator('#share-allow-download').uncheck();
    await pageA.locator('#share-watermark-mode').selectOption('tiled');
    await pageA.locator('#share-watermark-text').waitFor({ state: 'visible', timeout: 5000 });
    await pageA.locator('#share-watermark-text').fill('CLIENT PROOF');
    await pageA.locator('#share-create-form button[type="submit"]').click();
    await pageA.locator('#share-created-banner:not([hidden])').waitFor({ timeout: 10000 });
    shareUrl = await pageA.locator('#share-created-banner input').inputValue();
    assert.ok(shareUrl.includes('/s/'), `Expected share URL, got: ${shareUrl}`);

    await pageA.goto(`${base}/shares`);
    await settled(pageA, '.pg-share-card');
    const cardText = await pageA.locator('.pg-share-card').first().innerText();
    assert.ok(cardText.includes('平铺水印') || cardText.includes('Tiled watermark'), `Expected watermark badge in share card: ${cardText}`);
    await checkResponsiveThemes(pageA, 'shares-watermark-badge');
  });

  const visitorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const visitorPage = await visitorCtx.newPage();
  attachObservers(visitorPage);

  await record('Visitor loads watermarked /s/:token preview image with download hidden', async () => {
    await visitorPage.goto(shareUrl);
    await settled(visitorPage, '#share-album-grid .pg-share-tile');
    assert.equal(await visitorPage.locator('#share-album-zip-btn, a[href*="download=1"]').count(), 0, 'Download buttons must be hidden when allow_download=0');

    // Open share lightbox to trigger /s/:token/media/:id/medium
    await visitorPage.locator('#share-album-grid .pg-share-tile').first().click();
    await settled(visitorPage, '#share-lightbox-dialog[open] img');
    await waitUntil(async () => {
      return await visitorPage.evaluate(() => {
        const imgs = [...document.querySelectorAll('#share-lightbox-dialog img')];
        return imgs.some((img) => img.complete && img.naturalWidth > 0 && /\/s\/[^/]+\/media\/[a-f0-9]{20}\/medium/.test(img.getAttribute('src') || ''));
      });
    }, 'watermarked medium image loaded in lightbox');
    assert.equal(await visitorPage.locator('#share-lightbox-download, #share-lightbox-dialog a[href*="download=1"]').count(), 0, 'Original download link must be hidden in lightbox');
    await checkResponsiveThemes(visitorPage, 'share-watermarked-lightbox');
  });

  await visitorCtx.close();
  await ctxB.close();
  await ctxA.close();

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
