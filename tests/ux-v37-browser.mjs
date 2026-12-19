#!/usr/bin/env node
// Wave G Playwright browser E2E verification:
// 1. Public /explore/recent renders #explore-rss-link -> /feed.xml (HTTP 200 application/atom+xml)
// 2. Public /user/ux12_viewer renders #profile-rss-link -> /user/ux12_viewer/feed.xml (HTTP 200 application/atom+xml)
// 3. /mine bulk selection toolbar opens #bulk-links-dialog via #bulk-export-links-btn
// 4. Switches all 6 formats (url, markdown, html, bbcode, json, csv) + medium/viewer variants with accurate output
// 5. Downloads export files via #bulk-links-download (json, csv, txt) and verifies non-empty content
// 6. 1440px / 390px Light & Dark zero horizontal overflow, 0 Page/Console/CSP/HTTP errors.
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
async function readDownloadText(download) {
  const filePath = await download.path();
  assert.ok(filePath, 'Download file path must exist');
  const content = await readFile(filePath, 'utf8');
  return { filename: download.suggestedFilename(), content };
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv37-'));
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
  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));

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
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
  const page = await ctx.newPage();
  attachObservers(page);

  await record('Public /explore/recent shows #explore-rss-link and serves valid Atom feed', async () => {
    await page.goto(`${base}/explore/recent`);
    await settled(page, '#explore-rss-link');
    const href = await page.locator('#explore-rss-link').getAttribute('href');
    assert.equal(href, '/feed.xml');
    const feedResp = await fetch(`${base}${href}`);
    assert.equal(feedResp.status, 200);
    assert.match(feedResp.headers.get('content-type') || '', /application\/atom\+xml/i);
    const body = await feedResp.text();
    assert.ok(body.includes('<feed xmlns="http://www.w3.org/2005/Atom">') && body.includes('<entry>'));
    await checkResponsiveThemes(page, 'explore-rss');
  });

  await record('Public /user/ux12_viewer shows #profile-rss-link pointing to /user/ux12_viewer/feed.xml', async () => {
    await page.goto(`${base}/user/ux12_viewer`);
    await settled(page, '#profile-rss-link');
    const href = await page.locator('#profile-rss-link').getAttribute('href');
    assert.equal(href, '/user/ux12_viewer/feed.xml');
    const feedResp = await fetch(`${base}${href}`);
    assert.equal(feedResp.status, 200);
    assert.match(feedResp.headers.get('content-type') || '', /application\/atom\+xml/i);
    const body = await feedResp.text();
    assert.ok(body.includes('<feed xmlns="http://www.w3.org/2005/Atom">') && body.includes('<entry>'));
    await checkResponsiveThemes(page, 'profile-rss');
  });

  await record('Bulk export links dialog supports all 6 formats, medium/viewer variants, and downloads', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');

    await page.goto(`${base}/mine`);
    await settled(page, '#selection-toggle');
    await page.locator('#selection-toggle').click();
    await page.locator('#bulk-toolbar:not([hidden]) #bulk-export-links-btn').waitFor({ timeout: 8000 });
    assert.equal(await page.locator('#bulk-export-links-btn').isDisabled(), true, 'Export links button should start disabled');

    const boxes = page.locator('#listing-grid .image-card input[data-image-id]');
    await boxes.nth(0).check({ force: true });
    await boxes.nth(1).check({ force: true });
    await waitUntil(async () => (await page.locator('#bulk-export-links-btn').isDisabled()) === false, 'export button enabled');

    await page.locator('#bulk-export-links-btn').click();
    await page.locator('#bulk-links-dialog[open] #bulk-links-preview').waitFor({ timeout: 8000 });

    const formats = ['url', 'markdown', 'html', 'bbcode', 'json', 'csv'];
    for (const fmt of formats) {
      await page.locator(`#bulk-links-dialog [data-export-format="${fmt}"]`).click();
      const val = await page.locator('#bulk-links-preview').inputValue();
      if (fmt === 'url') {
        const lines = val.trim().split('\n');
        assert.equal(lines.length, 2);
        assert.ok(lines.every((line) => line.startsWith(`${base}/media/`) && line.endsWith('/original')));
      } else if (fmt === 'markdown') {
        const lines = val.trim().split('\n');
        assert.equal(lines.length, 2);
        assert.ok(lines.every((line) => /^!\[.+\]\(http.+\/original\)$/.test(line)));
      } else if (fmt === 'html') {
        const lines = val.trim().split('\n');
        assert.equal(lines.length, 2);
        assert.ok(lines.every((line) => line.startsWith('<img src="') && line.includes('loading="lazy"')));
      } else if (fmt === 'bbcode') {
        const lines = val.trim().split('\n');
        assert.equal(lines.length, 2);
        assert.ok(lines.every((line) => line.startsWith('[img]') && line.endsWith('[/img]')));
      } else if (fmt === 'json') {
        const parsed = JSON.parse(val);
        assert.ok(Array.isArray(parsed));
        assert.equal(parsed.length, 2);
        for (const row of parsed) {
          for (const key of ['id', 'title', 'url', 'viewer_url', 'width', 'height', 'size']) {
            assert.ok(key in row, `Missing JSON field ${key}`);
          }
          assert.ok(row.url.endsWith('/original'));
        }
      } else if (fmt === 'csv') {
        const lines = val.trim().split(/\r?\n/);
        assert.equal(lines[0], 'id,title,url,viewer_url,width,height,size');
        assert.equal(lines.length, 3);
      }
    }

    // Switch variant to medium
    await page.locator('#bulk-links-variant').selectOption('medium');
    await page.locator('#bulk-links-dialog [data-export-format="url"]').click();
    const medLines = (await page.locator('#bulk-links-preview').inputValue()).trim().split('\n');
    assert.ok(medLines.length === 2 && medLines.every((l) => l.endsWith('/medium')), JSON.stringify(medLines));

    // Switch variant to viewer and validate JSON
    await page.locator('#bulk-links-variant').selectOption('viewer');
    await page.locator('#bulk-links-dialog [data-export-format="json"]').click();
    const viewerJson = JSON.parse(await page.locator('#bulk-links-preview').inputValue());
    assert.ok(viewerJson.length === 2 && viewerJson.every((row) => row.url.includes('/image/')), JSON.stringify(viewerJson));

    // Responsive + Light/Dark overflow check with dialog open
    await checkResponsiveThemes(page, 'bulk-links-dialog');

    // Verify browser downloads for JSON, CSV, and TXT
    const [jsonDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#bulk-links-download').click(),
    ]);
    const jsonFile = await readDownloadText(jsonDl);
    assert.equal(jsonFile.filename, 'pagenest-links.json');
    assert.equal(JSON.parse(jsonFile.content).length, 2);

    await page.locator('#bulk-links-dialog [data-export-format="csv"]').click();
    const [csvDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#bulk-links-download').click(),
    ]);
    const csvFile = await readDownloadText(csvDl);
    assert.equal(csvFile.filename, 'pagenest-links.csv');
    assert.ok(csvFile.content.startsWith('id,title,url,viewer_url,width,height,size'));

    await page.locator('#bulk-links-dialog [data-export-format="markdown"]').click();
    const [txtDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#bulk-links-download').click(),
    ]);
    const txtFile = await readDownloadText(txtDl);
    assert.equal(txtFile.filename, 'pagenest-links.txt');
    assert.ok(txtFile.content.includes('!['));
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
