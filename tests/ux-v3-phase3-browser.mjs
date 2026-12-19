#!/usr/bin/env node
// Phase 3 Playwright browser E2E verification:
// - Album header & Lightbox Share Manager modals
// - /s/:token guest zero-sidebar Showcase (password unlock, allow_download=0 hiding download controls, album lightbox)
// - /shares overview list & revocation
// - /api-v1 Scoped API Token creation & usage/scope badges
// - /manage/webhooks admin configuration, test queue, and delivery log viewer
// Across 1440x900 & 390x844 viewports and Light & Dark themes with 0 Console / Page / CSP / HTTP errors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const phpBin = process.env.PHP_BIN || 'php';

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isReadableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePlaywrightPath() {
  const explicit = process.env.PLAYWRIGHT_CORE_PATH;
  if (explicit) {
    if (isReadableFile(explicit)) return explicit;
    if (isReadableFile(join(explicit, 'index.mjs'))) return join(explicit, 'index.mjs');
  }
  const candidates = [
    join(root, 'node_modules/playwright-core/index.mjs'),
    '/opt/pagenest-performance/runtime/node_modules/playwright-core/index.mjs',
    '/usr/local/lib/node_modules/playwright-core/index.mjs',
  ];
  for (const candidate of candidates) {
    if (isReadableFile(candidate)) return candidate;
  }
  try {
    const req = createRequire(import.meta.url);
    return req.resolve('playwright-core');
  } catch {
    throw new Error('playwright-core not found. Set PLAYWRIGHT_CORE_PATH or install playwright-core.');
  }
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
      const entries = readdirSync(cacheRoot).sort().reverse();
      for (const entry of entries) {
        if (!entry.startsWith('chromium')) continue;
        const probes = [
          join(cacheRoot, entry, 'chrome-linux/headless_shell'),
          join(cacheRoot, entry, 'chrome-linux/chrome'),
          join(cacheRoot, entry, 'chrome-linux64/chrome'),
          join(cacheRoot, entry, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
          join(cacheRoot, entry, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        ];
        for (const probe of probes) {
          if (isExecutable(probe)) return probe;
        }
      }
    } catch {}
  }

  const systemCandidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const candidate of systemCandidates) {
    if (isExecutable(candidate)) return candidate;
  }
  throw new Error('Chromium executable not found. Set BROWSER_BIN to a Chromium or headless_shell binary.');
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
async function waitUntil(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(60);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => server.listen(0, '127.0.0.1', resolvePromise).once('error', reject));
  const { port } = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  return port;
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv3-phase3-'));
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
  target.on('pageerror', (error) => {
    pageErrors.push({ step: currentStep, message: error.message });
  });
  target.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to load|Refused to execute|Refused to apply|CSP/i.test(text)) {
      cspErrors.push({ step: currentStep, message: text });
    } else if (msg.type() === 'error') {
      consoleErrors.push({ step: currentStep, message: text });
    }
  });
  target.on('response', (res) => {
    if (res.status() >= 400) {
      httpErrors.push({ step: currentStep, status: res.status(), path: new URL(res.url()).pathname });
    }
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
  await page.evaluate(() => new Promise((resolvePromise) => requestAnimationFrame(() => requestAnimationFrame(resolvePromise))));
}

async function assertNoOverflow(page, label) {
  const box = await page.evaluate(() => ({
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  assert.ok(box.scrollWidth <= box.width, `${label}: horizontal overflow ${box.scrollWidth} > ${box.width}`);
}

async function setTheme(page, theme) {
  await page.evaluate((next) => {
    localStorage.setItem('gallery-theme', next);
    document.documentElement.dataset.theme = next;
  }, theme);
  await page.reload();
  const applied = await page.evaluate(() => document.documentElement.dataset.theme);
  assert.equal(applied, theme, `Expected theme "${theme}" after reload, got "${applied}"`);
}

async function checkResponsiveThemes(page, readySelector, labelPrefix) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, 'light');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 1440 light`);

  await setTheme(page, 'dark');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 1440 dark`);

  await page.setViewportSize({ width: 390, height: 844 });
  await setTheme(page, 'light');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 390 light`);

  await setTheme(page, 'dark');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 390 dark`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(page, 'light');
  await settled(page, readySelector);
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  // 1. Seed synthetic fixture and promote ux12_viewer to admin for Phase 3 full flow
  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  execFileSync(
    phpBin,
    [
      '-r',
      '$db = new PDO("sqlite:" . $argv[1]); $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION); $db->exec("UPDATE users SET role = \'admin\' WHERE username = \'ux12_viewer\'");',
      join(runtimeDir, 'gallery.sqlite'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    {
      cwd: root,
      env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'split' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  phpServer.stdout.on('data', (c) => { serverLog += c; });
  phpServer.stderr.on('data', (c) => { serverLog += c; });

  await waitUntil(async () => {
    const res = await fetch(`${base}/api/health`);
    return res.ok;
  }, 'PHP server health');

  browser = await chromium.launch({
    executablePath: browserBin,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ownerCtx.newPage();
  attachObservers(page);

  let singleShareUrl = '';
  let albumShareUrl = '';

  await record('Login as promoted admin ux12_viewer', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill('ux12_viewer');
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '#site-menu a[href="/shares"]');
  });

  await record('Album page Share Manager modal creates album share link cleanly', async () => {
    await page.goto(`${base}/album/${fixtureMeta.primary_album_id}`);
    await settled(page, '#album-share-links');
    await page.locator('#album-share-links').click();
    await settled(page, '#share-manager-dialog[open]');

    await page.locator('#share-label').fill('Phase3 Album Showcase');
    await page.locator('#share-create-form button[type="submit"]').click();
    await settled(page, '#share-created-banner .pg-share-url-input');
    albumShareUrl = await page.locator('#share-created-banner .pg-share-url-input').inputValue();
    assert.ok(albumShareUrl.includes('/s/'), `Expected /s/ URL, got ${albumShareUrl}`);
    await page.locator('#share-manager-dialog .close-button').click();
    await waitUntil(async () => (await page.locator('#share-manager-dialog').count()) === 0, 'close album share modal');
  });

  await record('Lightbox Split Inspector Share Manager creates password + no-download share link', async () => {
    await page.locator('#listing-grid .image-card .image-card-link').first().click();
    await settled(page, '#listing-viewer[open] #viewer-share-links');
    await page.locator('#viewer-share-links').click();
    await settled(page, '#share-manager-dialog[open]');

    await page.locator('#share-label').fill('Restricted Client Frame');
    await page.locator('#share-password').fill('share-lock-2026');
    await page.locator('#share-allow-download').uncheck();
    await page.locator('#share-create-form button[type="submit"]').click();
    await settled(page, '#share-created-banner .pg-share-url-input');
    singleShareUrl = await page.locator('#share-created-banner .pg-share-url-input').inputValue();
    assert.ok(singleShareUrl.includes('/s/'), `Expected /s/ URL, got ${singleShareUrl}`);

    await page.locator('#share-manager-dialog .close-button').click();
    await waitUntil(async () => (await page.locator('#share-manager-dialog').count()) === 0, 'close viewer share modal');
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#listing-viewer[open]').count()) === 0, 'close listing viewer');
  });

  await record('Guest /s/:token password unlock, Showcase zero sidebar, allow_download=0 & 1440/390 Light/Dark', async () => {
    const guestCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const guestPage = await guestCtx.newPage();
    attachObservers(guestPage);
    try {
      await guestPage.goto(singleShareUrl);
      await settled(guestPage, '#share-unlock-form');
      const lockMode = await guestPage.evaluate(() => document.body.dataset.shellMode);
      assert.equal(lockMode, 'showcase', `Expected showcase shellMode on lock screen, got ${lockMode}`);
      await assertNoOverflow(guestPage, 'share lock 1440 light');

      await guestPage.locator('#share-unlock-password').fill('share-lock-2026');
      await guestPage.locator('#share-unlock-form button[type="submit"]').click();
      await settled(guestPage, '#share-single-img');

      assert.equal(await guestPage.locator('#share-download-btn').count(), 0, 'allow_download=0 must hide download button');
      assert.equal(await guestPage.locator('[download]').count(), 0, 'allow_download=0 must not render download links');
      const shellMode = await guestPage.evaluate(() => document.body.dataset.shellMode);
      assert.equal(shellMode, 'showcase', `Expected showcase shellMode on single share, got ${shellMode}`);
      assert.equal(await guestPage.locator('#site-menu').isVisible(), false, 'Sidebar must stay hidden in /s/:token showcase mode');
      const sidebarInert = await guestPage.evaluate(() => Boolean(document.getElementById('site-menu')?.inert));
      assert.equal(sidebarInert, true, 'Sidebar must be inert in /s/:token showcase mode');

      await checkResponsiveThemes(guestPage, '#share-single-img', 'single share');

      // Visit album share showcase + open share lightbox
      await guestPage.goto(albumShareUrl);
      await settled(guestPage, '#share-album-grid .image-card');
      await checkResponsiveThemes(guestPage, '#share-album-grid .image-card', 'album share');

      await guestPage.locator('#share-album-grid .image-card a.image-card-link').first().click();
      await settled(guestPage, '#share-lightbox-dialog[open] #share-lightbox-download');
      await guestPage.locator('#share-lightbox-dialog .close-button').click();
    } finally {
      await guestCtx.close();
    }
  });

  await record('/shares overview displays links, revokes link, 1440/390 Light/Dark', async () => {
    await page.goto(`${base}/shares`);
    await settled(page, '#shares-overview-list .pg-share-card');
    const cardCount = await page.locator('#shares-overview-list .pg-share-card').count();
    assert.ok(cardCount >= 2, `Expected >= 2 share cards, got ${cardCount}`);

    const firstCard = page.locator('#shares-overview-list .pg-share-card').first();
    await firstCard.locator('[data-action="revoke"]').click();
    await waitUntil(async () => (await firstCard.getAttribute('class'))?.includes('is-revoked'), 'share card revoked class');

    await checkResponsiveThemes(page, '#shares-overview-list .pg-share-card', '/shares');
  });

  await record('/api-v1 Scoped API Token creation & badge display + /settings/api sync', async () => {
    await page.goto(`${base}/api-v1`);
    await settled(page, '#key-form #key-album');
    await page.locator('#key-form #key-album option[value="' + fixtureMeta.primary_album_id + '"]').waitFor({ state: 'attached', timeout: 15000 });

    await page.locator('#key-name').fill('phase3-scoped-cli');
    await page.locator('#key-form input[name="scopes"][value="manage"]').uncheck();
    await page.locator('#key-album').selectOption(fixtureMeta.primary_album_id);
    await page.locator('#key-expires').selectOption('30');
    await page.locator('#key-form button[type="submit"]').click();

    await settled(page, '#key-secret .secret-output');
    const tokenText = (await page.locator('#key-secret .secret-output').innerText()).trim();
    assert.ok(tokenText.length >= 20, 'Generated scoped token must be non-empty');
    await settled(page, '#key-list .key-item');
    const itemText = await page.locator('#key-list .key-item').first().innerText();
    assert.ok(itemText.includes('upload') && itemText.includes('read'), `Expected scope pills in key item: ${itemText}`);

    await checkResponsiveThemes(page, '#key-list .key-item', '/api-v1');

    await page.goto(`${base}/settings/api`);
    await settled(page, '#key-list .key-item');
  });

  await record('/manage/webhooks admin config, test dispatch queue & logs + 1440/390 Light/Dark', async () => {
    await page.goto(`${base}/manage/webhooks`);
    await settled(page, '#webhook-form');

    await page.locator('#webhook-name').fill('Phase3 Alert Bot');
    await page.locator('#webhook-provider').selectOption('feishu');
    await page.locator('#webhook-url').fill('https://hooks.example.org/ingest/phase3-e2e');
    await page.locator('#webhook-secret').fill('phase3-feishu-secret');
    await page.locator('#webhook-form button[type="submit"]').click();

    await settled(page, '#webhooks-list .pg-webhook-item');
    const hookCard = page.locator('#webhooks-list .pg-webhook-item').first();
    await hookCard.getByRole('button', { name: /测试发送|Send test/ }).click();
    await settled(page, '#webhook-deliveries tbody tr');

    const logText = await page.locator('#webhook-deliveries tbody tr').first().innerText();
    assert.ok(logText.includes('webhook.test'), `Expected webhook.test row, got ${logText}`);

    await checkResponsiveThemes(page, '#webhook-deliveries tbody tr', '/manage/webhooks');
  });

  assert.equal(pageErrors.length, 0, `pageErrors: ${JSON.stringify(pageErrors)}`);
  assert.equal(consoleErrors.length, 0, `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(cspErrors.length, 0, `cspErrors: ${JSON.stringify(cspErrors)}`);
  assert.equal(httpErrors.length, 0, `httpErrors: ${JSON.stringify(httpErrors)}`);

  console.log(JSON.stringify({ ok: true, checks, pageErrors: 0, consoleErrors: 0, cspErrors: 0, httpErrors: 0 }, null, 2));
} catch (error) {
  let domDebug = null;
  try {
    domDebug = await browser?.contexts()?.[0]?.pages()?.[0]?.evaluate(() => ({
      url: location.href,
      shellMode: document.body.dataset.shellMode,
      bodyClass: document.body.className,
    }));
  } catch {}
  console.error(JSON.stringify({ ok: false, step: currentStep, message: error.message, domDebug, pageErrors, consoleErrors, cspErrors, httpErrors, serverLogTail: serverLog.slice(-2000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
