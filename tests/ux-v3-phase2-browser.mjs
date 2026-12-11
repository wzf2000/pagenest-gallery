#!/usr/bin/env node
// Phase 2 Playwright browser verification: /timeline (1440/390 Light/Dark, sticky months, filters, lightbox 0-refetch),
// command palette timeline route, and album / batch selection ZIP archive downloads.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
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
  for (const c of [
    join(root, 'node_modules/playwright-core/index.mjs'),
    '/opt/pagenest-performance/runtime/node_modules/playwright-core/index.mjs',
    '/usr/local/lib/node_modules/playwright-core/index.mjs',
  ]) {
    if (isReadableFile(c)) return c;
  }
  const req = createRequire(import.meta.url);
  return req.resolve('playwright-core');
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
  for (const c of [
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]) {
    if (isExecutable(c)) return c;
  }
  throw new Error('Chromium executable not found.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try { if (await fn()) return; } catch (e) { lastError = e; }
    await sleep(60);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveFn, rejectFn) => server.listen(0, '127.0.0.1', resolveFn).once('error', rejectFn));
  const { port } = server.address();
  await new Promise((resolveFn) => server.close(resolveFn));
  return port;
}

async function readDownloadZipHeader(download) {
  const suggested = download.suggestedFilename();
  assert.ok(suggested.toLowerCase().endsWith('.zip'), `Expected .zip download filename, got ${suggested}`);
  const filePath = await download.path();
  assert.ok(filePath, 'Download temp path unavailable');
  const buf = readFileSync(filePath);
  assert.ok(buf.length >= 22, `ZIP buffer too small: ${buf.length}`);
  assert.equal(buf.subarray(0, 4).toString('binary'), 'PK\x03\x04', 'Expected ZIP local file header signature');
  return { suggested, size: buf.length };
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv3-phase2-'));
const runtimeDir = join(scratch, 'runtime');
let phpServer = null;
let browser = null;
let currentStep = 'setup';
let serverLog = '';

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
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function assertNoOverflow(page, label) {
  const box = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(box.scrollWidth <= box.width, `${label}: horizontal overflow ${box.scrollWidth} > ${box.width}`);
}

async function setTheme(page, theme) {
  await page.evaluate((next) => {
    localStorage.setItem('gallery-theme', next);
    document.documentElement.dataset.theme = next;
  }, theme);
  await page.reload();
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  // 1. Seed fixture using ux12-fixture.php and enrich with two capture months + panorama flag + FTS rebuild
  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const augmentPhp = `
    require $argv[1] . '/src/bootstrap.php';
    $db = new PDO('sqlite:' . $argv[2]);
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $viewerId = $db->query("SELECT id FROM users WHERE username = 'ux12_viewer'")->fetchColumn();
    $rows = $db->query("SELECT id FROM images WHERE user_id = " . $db->quote($viewerId) . " AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20")->fetchAll(PDO::FETCH_COLUMN);
    foreach ($rows as $idx => $id) {
      if ($idx < 6) {
        $db->prepare('UPDATE images SET captured_at = ? WHERE id = ?')->execute([sprintf('2026-10-%02dT10:00:00Z', 20 - $idx), $id]);
      } else {
        $db->prepare('UPDATE images SET captured_at = ? WHERE id = ?')->execute([sprintf('2026-09-%02dT15:30:00Z', 28 - $idx), $id]);
      }
    }
    if (!empty($rows[0])) {
      $db->prepare('UPDATE images SET is_panorama = 1 WHERE id = ?')->execute([$rows[0]]);
    }
    Gallery\\SearchIndex::rebuild($db);
    echo json_encode(['panoramaId' => $rows[0] ?? null]);
  `;
  const meta = JSON.parse(execFileSync(phpBin, ['-r', augmentPhp, root, join(runtimeDir, 'gallery.sqlite')], { encoding: 'utf8' }));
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
  await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

  browser = await chromium.launch({
    executablePath: browserBin,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
  const page = await context.newPage();
  attachObservers(page);

  await record('Login via Auth UI & verify sidebar Timeline link', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill('ux12_viewer');
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'redirect after login');
    await settled(page, '#site-menu a[href="/timeline"]');
    assert.equal(await page.locator('#site-menu a[href="/timeline"]').count(), 1);
  });

  await record('/timeline 1440/390 Light & Dark layout, sticky YYYY 年 MM 月 header & zero overflow', async () => {
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        await page.goto(`${base}/timeline`);
        await settled(page, '.pg-timeline-section');
        await assertNoOverflow(page, `/timeline:${vp.width}:${theme}`);

        const monthInfo = await page.evaluate(() => {
          const title = document.querySelector('.pg-timeline-month-title')?.textContent?.trim() || '';
          const countEl = document.querySelector('.pg-timeline-month-count');
          const countStyle = countEl ? getComputedStyle(countEl).fontVariantNumeric : '';
          return { title, countStyle };
        });
        assert.match(monthInfo.title, /^\d{4} 年 \d{2} 月$/, `Expected YYYY 年 MM 月 month header, got "${monthInfo.title}"`);
        assert.match(monthInfo.countStyle, /tabular-nums/, `Expected tabular-nums on month count, got "${monthInfo.countStyle}"`);

        // Verify sticky header stacks cleanly beneath timeline subbar on scroll
        await page.evaluate(() => window.scrollTo(0, 320));
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const stickyCheck = await page.evaluate(() => {
          const sub = document.querySelector('.pg-timeline-subbar')?.getBoundingClientRect();
          const hdr = document.querySelector('.pg-timeline-month-header')?.getBoundingClientRect();
          return sub && hdr ? { subBottom: sub.bottom, hdrTop: hdr.top } : null;
        });
        assert.ok(stickyCheck && stickyCheck.hdrTop >= stickyCheck.subBottom - 1.5, `Sticky month header overlaps subbar (${vp.width}:${theme}): ${JSON.stringify(stickyCheck)}`);
        await page.evaluate(() => window.scrollTo(0, 0));
      }
    }
    await setTheme(page, 'light');
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await record('/timeline media filter bar (panorama/all) & month navigation', async () => {
    await page.goto(`${base}/timeline`);
    await settled(page, '.pg-timeline-grid .image-card');

    await page.locator('.pg-timeline-filter-pill[data-media="panorama"]').click();
    await waitUntil(() => new URL(page.url()).searchParams.get('media') === 'panorama', 'media=panorama URL');
    await settled(page, '.pg-timeline-grid .image-card');
    assert.equal(await page.locator('.pg-timeline-grid .image-card').count(), 1);
    if (meta.panoramaId) {
      const firstId = await page.locator('.pg-timeline-grid .image-card').first().getAttribute('data-id');
      assert.equal(firstId, meta.panoramaId);
    }

    await page.locator('.pg-timeline-filter-pill[data-media="all"]').click();
    await waitUntil(() => !new URL(page.url()).searchParams.has('media'), 'media=all URL reset');
    await settled(page, '.pg-timeline-grid .image-card');
    assert.ok(await page.locator('.pg-timeline-grid .image-card').count() > 1);
  });

  await record('/timeline Dual-Pane Lightbox opens & closes with 0 extra requests', async () => {
    let networkRequests = 0;
    const countListener = () => { networkRequests += 1; };
    page.on('request', countListener);

    await page.locator('.pg-timeline-grid .image-card a.image-card-link').first().click();
    await page.locator('#listing-viewer[open]').first().waitFor({ timeout: 10000 });
    await sleep(150);

    const beforeClose = networkRequests;
    await page.keyboard.press('Escape');
    await waitUntil(async () => new URL(page.url()).pathname === '/timeline' && (await page.locator('#listing-viewer[open]').count()) === 0, 'lightbox closed back to /timeline');
    await sleep(200);
    page.off('request', countListener);

    assert.equal(networkRequests, beforeClose, 'Closing lightbox back to /timeline must incur 0 extra HTTP requests');
  });

  await record('Command Palette navigates cleanly to /timeline', async () => {
    await page.goto(`${base}/mine`);
    await settled(page, '#listing-grid .image-card');
    await page.locator('#top-search-toggle').click();
    await page.locator('#command-palette-dialog[open]').waitFor({ timeout: 8000 });
    await page.locator('#command-palette-input').fill('时间轴');
    await waitUntil(async () => (await page.locator('#command-palette-list [role="option"]').count()) >= 1, 'timeline command item');
    await page.keyboard.press('Enter');
    await waitUntil(() => new URL(page.url()).pathname === '/timeline', 'navigated to /timeline via command palette');
    await settled(page, '.pg-timeline-grid .image-card');
  });

  await record('Album detail page #album-zip-export downloads valid ZIP archive', async () => {
    await page.goto(`${base}/album/${fixtureMeta.primary_album_id}`);
    await settled(page, '#album-zip-export');

    // Preserve button order guarantee from ux-v2-browser: ZIP export sits after 分享
    const btnTexts = await page.locator('.album-actions button').allInnerTexts();
    const shareIdx = btnTexts.findIndex((text) => /分享|Share/.test(text));
    const zipIdx = btnTexts.findIndex((text) => /ZIP/.test(text));
    assert.ok(shareIdx >= 0 && zipIdx > shareIdx, `Expected ZIP button after 分享, got ${JSON.stringify(btnTexts)}`);

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.locator('#album-zip-export').click(),
    ]);
    const zipInfo = await readDownloadZipHeader(download);
    assert.ok(zipInfo.size > 100, `Unexpected tiny ZIP size: ${zipInfo.size}`);
  });

  await record('Bulk selection toolbar #bulk-zip-export downloads valid ZIP archive', async () => {
    await page.goto(`${base}/mine`);
    await settled(page, '#selection-toggle');

    await page.locator('#selection-toggle').click();
    await page.locator('#bulk-toolbar:not([hidden])').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('#bulk-zip-export').isDisabled(), true, '#bulk-zip-export should start disabled before selecting images');

    const checkboxes = page.locator('#listing-grid .image-card input[data-image-id]');
    await checkboxes.nth(0).check({ force: true });
    await checkboxes.nth(1).check({ force: true });
    await waitUntil(async () => (await page.locator('#bulk-zip-export').isDisabled()) === false, '#bulk-zip-export enabled');

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.locator('#bulk-zip-export').click(),
    ]);
    const zipInfo = await readDownloadZipHeader(download);
    assert.ok(zipInfo.size > 100, `Unexpected tiny batch ZIP size: ${zipInfo.size}`);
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
