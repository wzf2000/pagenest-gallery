#!/usr/bin/env node
// Wave L Playwright browser E2E verification:
// 1. Lightbox keyboard culling (4 -> 4 stars, y -> Pick, x -> Reject) persists across reload.
// 2. /mine quick triage filter bar (Pick / 3★+) & #bulk-edit-dialog batch pattern rename + #bulk-links-dialog metadata CSV export.
// 3. /settings/profile saves editorial layout & social links; album edit toggles featured & focal point;
//    /user/:username renders featured album banner, social pills, object-position focal point, and editorial layout.
// 4. Light/dark themes & 1440/390 viewports with 0 pageErrors/consoleErrors/cspErrors/httpErrors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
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

const scratch = await mkdtemp(join('/tmp', 'pg-uxv42-'));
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
  const firstImageId = fixtureMeta.image_id;
  assert.ok(typeof firstImageId === 'string' && /^[a-f0-9]{20}$/.test(firstImageId), 'Missing image_id in fixture.json');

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

  await record('Login as fixture owner', async () => {
    await login(page, base, fixtureMeta.username, fixtureMeta.password);
  });

  await record('Lightbox keyboard culling persists across reload', async () => {
    await page.goto(`${base}/image/${firstImageId}`);
    await settled(page, '#viewer-cull-panel');

    await page.keyboard.press('4');
    await waitUntil(async () => {
      return await page.locator('#viewer-cull-panel .viewer-cull-star[data-rating="4"]').getAttribute('aria-pressed') === 'true';
    }, '4-star rating active');

    await page.keyboard.press('y');
    await waitUntil(async () => {
      return await page.locator('#viewer-cull-panel .viewer-cull-flag-btn[data-cull-flag="pick"]').getAttribute('aria-pressed') === 'true';
    }, 'pick flag active');

    await page.reload();
    await settled(page, '#viewer-cull-panel');
    assert.equal(await page.locator('#viewer-cull-panel .viewer-cull-star[data-rating="4"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#viewer-cull-panel .viewer-cull-flag-btn[data-cull-flag="pick"]').getAttribute('aria-pressed'), 'true');

    await page.keyboard.press('x');
    await waitUntil(async () => {
      return await page.locator('#viewer-cull-panel .viewer-cull-flag-btn[data-cull-flag="reject"]').getAttribute('aria-pressed') === 'true';
    }, 'reject flag active');

    await checkResponsiveThemes(page, 'lightbox-cull');

    // Restore pick flag so /mine filter finds it
    await page.keyboard.press('y');
    await waitUntil(async () => {
      return await page.locator('#viewer-cull-panel .viewer-cull-flag-btn[data-cull-flag="pick"]').getAttribute('aria-pressed') === 'true';
    }, 'pick restored');
  });

  await record('/mine triage filter bar + bulk rename + metadata CSV export', async () => {
    await page.goto(`${base}/mine`);
    await settled(page, '#cull-filter-bar');

    await page.locator('#cull-filter-bar button[data-cull-filter="pick"]').click();
    await waitUntil(async () => {
      return (await page.locator(`#listing-grid .image-card[data-id="${firstImageId}"]`).count()) === 1;
    }, 'picked image filtered in /mine');

    await page.locator('#cull-filter-bar button[data-cull-filter="rating3"]').click();
    await waitUntil(async () => {
      return (await page.locator(`#listing-grid .image-card[data-id="${firstImageId}"]`).count()) === 1;
    }, '3★+ image filtered in /mine');

    await checkResponsiveThemes(page, 'mine-cull');

    // Select first 2 visible images on /mine (all)
    await page.locator('#cull-filter-bar button[data-cull-filter="all"]').click();
    await waitUntil(async () => {
      const pressed = await page.locator('#cull-filter-bar button[data-cull-filter="all"]').getAttribute('aria-pressed');
      const count = await page.locator('#listing-grid .image-card').count();
      return pressed === 'true' && count >= 2;
    }, 'all images loaded on /mine');
    await settled(page, '#selection-toggle');
    await page.locator('#selection-toggle').click();
    await settled(page, '#bulk-toolbar');
    const checksInGrid = page.locator('#listing-grid .image-card .card-select input[type="checkbox"]');
    await checksInGrid.nth(0).check();
    await checksInGrid.nth(1).check();

    // Open #bulk-edit-dialog -> rename
    await page.locator('#bulk-edit-btn').click();
    await settled(page, '#bulk-edit-dialog');
    await page.locator('#bulk-edit-action').selectOption('rename');
    await page.locator('#bulk-edit-rename-pattern').fill('WaveL-{n:03}');
    await page.locator('#bulk-edit-rename-start').fill('10');
    await waitUntil(async () => {
      const txt = await page.locator('#bulk-edit-rename-preview').textContent();
      return Boolean(txt && txt.includes('WaveL-010'));
    }, 'rename live preview');
    await page.locator('#bulk-edit-submit').click();
    await waitUntil(async () => (await page.locator('#bulk-edit-dialog[open]').count()) === 0, 'rename dialog closed');
    await waitUntil(async () => {
      const txt = await page.locator('#listing-grid .image-card-title').first().textContent();
      return Boolean(txt && txt.includes('WaveL-010'));
    }, 'renamed title rendered in /mine');

    // Re-select first item and open #bulk-links-dialog -> metadata CSV
    if (!(await page.locator('#bulk-toolbar').isVisible())) {
      await page.locator('#selection-toggle').click();
      await settled(page, '#bulk-toolbar');
    }
    await page.locator('#listing-grid .image-card .card-select input[type="checkbox"]').nth(0).check();
    await page.locator('#bulk-export-links-btn').click();
    await settled(page, '#bulk-links-dialog');
    await page.locator('#bulk-links-dialog button[data-export-format="metadata_csv"]').click();
    await waitUntil(async () => {
      const val = await page.locator('#bulk-links-preview').inputValue();
      return val.startsWith('id,title,filename,') && val.includes('rating,cull_flag') && val.includes('WaveL-010');
    }, 'metadata CSV preview');
    await page.locator('#bulk-links-dialog .close-button').click();
  });

  await record('Profile editorial layout, social links, featured album & focal point', async () => {
    await page.goto(`${base}/settings/profile`);
    await settled(page, '#profile-form');
    await page.locator('#profile-portfolio-layout').selectOption('editorial');
    await page.locator('#profile-social-add').click();
    await page.locator('.profile-social-label').first().fill('Portfolio');
    await page.locator('.profile-social-url').first().fill('https://example.com/creator');
    await page.locator('#profile-save').click();
    await waitUntil(async () => {
      const t = await page.locator('.toast-stack').textContent();
      return Boolean(t && t.length > 0);
    }, 'profile saved toast');

    // Create a featured public album or update existing fixture album via API then edit focal point in UI
    const albumId = await page.evaluate(async () => {
      const ses = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const res = await fetch('/api/albums?scope=mine', { credentials: 'same-origin' }).then((r) => r.json());
      const pub = (res.items || []).find((a) => a.visibility === 'public' && !a.password_protected);
      if (pub) return pub.id;
      const created = await fetch('/api/albums', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ses.csrf },
        body: JSON.stringify({ title: 'Featured Showcase', visibility: 'public', is_featured: true }),
      }).then((r) => r.json());
      return created.album.id;
    });

    await page.goto(`${base}/album/${albumId}`);
    await settled(page, '.album-page-header');
    await page.locator('.album-actions button', { hasText: /编辑|Edit/ }).first().click();
    await settled(page, '#album-form');
    await page.locator('#album-is-featured').check();
    const focalBox = page.locator('#album-focal-preview');
    if (await focalBox.isVisible()) {
      await focalBox.scrollIntoViewIfNeeded();
      const box = await focalBox.boundingBox();
      await focalBox.click({ position: { x: Math.round(box.width * 0.25), y: Math.round(box.height * 0.75) } });
      await waitUntil(async () => {
        const text = await page.locator('#album-focal-readout').textContent();
        return Boolean(text && /2[456]%/.test(text) && /7[456]%/.test(text));
      }, 'focal readout updated');
    }
    await page.locator('#album-form button[type="submit"]').click();
    await waitUntil(async () => (await page.locator('#album-dialog[open]').count()) === 0, 'album dialog closed');

    await page.goto(`${base}/user/${fixtureMeta.username}`);
    await settled(page, '#profile-social-links');
    assert.equal(await page.locator('.profile-social-pill', { hasText: 'Portfolio' }).count(), 1);
    await settled(page, '#profile-featured-albums');
    assert.equal(await page.locator('#listing-grid').getAttribute('data-view'), 'editorial');
    const featImg = page.locator('#profile-featured-albums .profile-featured-media img').first();
    if (await featImg.count()) {
      const objPos = await featImg.evaluate((el) => getComputedStyle(el).objectPosition);
      assert.ok(objPos.includes('25%'), `Expected focal objectPosition ~25%, got ${objPos}`);
    }
    await checkResponsiveThemes(page, 'user-editorial-portfolio');
  });

  assert.deepEqual(pageErrors, [], `pageErrors: ${JSON.stringify(pageErrors)}`);
  assert.deepEqual(consoleErrors, [], `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  assert.deepEqual(cspErrors, [], `cspErrors: ${JSON.stringify(cspErrors)}`);
  assert.deepEqual(httpErrors, [], `httpErrors: ${JSON.stringify(httpErrors)}`);

  console.log(JSON.stringify({
    ok: true,
    checks,
    pageErrors: pageErrors.length,
    consoleErrors: consoleErrors.length,
    cspErrors: cspErrors.length,
    httpErrors: httpErrors.length,
  }));
} catch (error) {
  console.error(`FAILED at step: ${currentStep}`);
  console.error(error?.stack || error);
  if (serverLog) console.error('--- SERVER LOG ---\n' + serverLog.slice(-2000));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (phpServer) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
