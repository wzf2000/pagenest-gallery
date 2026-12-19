#!/usr/bin/env node
// Wave H Playwright browser E2E verification:
// 1. /manage/diagnostics renders runtime, extensions, codecs, SQLite/disk bars, and 5 background queues;
//    clicking #diagnostics-run-check-btn displays quick_check: ok. 1440/390 Light & Dark zero overflow.
// 2. /manage/tags merges two tags via #tag-merge-form and prunes unused orphan tag via #tag-prune-unused-btn.
//    1440/390 Light & Dark zero overflow.
// 3. Upload modal queue reorder (.upload-move-down / .upload-move-up) swaps queue order cleanly, and
//    enabling #upload-preflight-dedupe triggers POST /api/uploads/preflight for instant zero-byte reuse
//    (zero POST /api/images requests).
// 4. 0 Page/Console/CSP/HTTP errors.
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv38-'));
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

  // Promote ux12_viewer to admin & seed one queue record for realistic diagnostics output
  execFileSync(phpBin, [
    '-r',
    '$db = new PDO("sqlite:" . $argv[1]);'
    + '$db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);'
    + '$db->exec("UPDATE users SET role = \'admin\' WHERE username = \'ux12_viewer\'");'
    + '$db->exec("INSERT INTO storage_cleanup (id, profile, fingerprint, object_key, created_at, attempts, last_error) VALUES (\'0123456789abcdef0123\', \'local\', \'\', \'2026/01/01/diag-seed.jpg\', \'2026-01-01T00:00:00Z\', 0, \'\')");',
    join(runtimeDir, 'gallery.sqlite'),
  ]);

  const dupPng = join(scratch, 'waveh-dup.png');
  const secondPng = join(scratch, 'waveh-second.png');
  execFileSync(phpBin, [
    '-r',
    '$a=imagecreatetruecolor(120,90);imagefill($a,0,0,imagecolorallocate($a,47,111,78));imagepng($a,$argv[1]);imagedestroy($a);'
    + '$b=imagecreatetruecolor(90,120);imagefill($b,0,0,imagecolorallocate($b,168,108,72));imagepng($b,$argv[2]);imagedestroy($b);',
    dupPng,
    secondPng,
  ]);
  const dupBytes = await readFile(dupPng);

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

  await record('Admin logs in and verifies /manage/diagnostics with 5 queues and quick_check: ok', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');

    await page.goto(`${base}/manage/diagnostics`);
    await settled(page, '#diagnostics-queues-table');
    const queueNames = await page.locator('#diagnostics-queues-table tbody tr').evaluateAll(
      (rows) => rows.map((tr) => tr.dataset.queue),
    );
    assert.deepEqual(queueNames, ['storage_cleanup', 'webhook_deliveries', 'ai_jobs', 'account_mail_outbox', 'upload_jobs']);
    const diagText = await page.locator('#management-content').innerText();
    assert.ok(!diagText.includes(runtimeDir), 'Physical runtime path must never appear in diagnostics UI');

    await page.locator('#diagnostics-run-check-btn').click();
    await page.locator('#diagnostics-check-result:not([hidden])').waitFor({ timeout: 10000 });
    const resultText = await page.locator('#diagnostics-check-result').innerText();
    assert.ok(resultText.includes('quick_check: ok'), `Expected quick_check: ok, got: ${resultText}`);

    await checkResponsiveThemes(page, 'manage-diagnostics');
  });

  await record('Admin merges two tags via #tag-merge-form and prunes orphan tag via #tag-prune-unused-btn', async () => {
    const { csrf } = await page.evaluate(async () => {
      const r = await fetch('/api/session');
      return r.json();
    });
    const postJson = async (path, body, method = 'POST') => page.evaluate(async ({ p, b, m, token }) => {
      const r = await fetch(p, {
        method: m,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(b),
      });
      if (!r.ok) throw new Error(`${m} ${p} failed: ${r.status}`);
      return r.json();
    }, { p: path, b: body, m: method, token: csrf });

    const tagSrc = (await postJson('/api/tags', { name: 'wavehsrc' })).tag;
    const tagTarget = (await postJson('/api/tags', { name: 'wavehtarget' })).tag;
    await postJson('/api/tags', { name: 'wavehorphan' });
    await postJson(`/api/images/${fixtureMeta.image_id}`, { tags: ['wavehsrc'] }, 'PATCH');

    await page.goto(`${base}/manage/tags`);
    await settled(page, '#tag-merge-form');
    await checkResponsiveThemes(page, 'manage-tags');

    await page.locator(`input.tag-select-checkbox[data-tag-id="${tagSrc.id}"]`).check();
    await page.locator('#tag-merge-target').selectOption(tagTarget.id);
    await waitUntil(async () => (await page.locator('#tag-merge-submit').isDisabled()) === false, 'merge button enabled');
    await page.locator('#tag-merge-submit').click();

    await waitUntil(async () => (await page.locator(`tr[data-tag-id="${tagSrc.id}"]`).count()) === 0, 'source tag removed after merge');
    const targetRowText = await page.locator(`tr[data-tag-id="${tagTarget.id}"]`).innerText();
    assert.ok(targetRowText.includes('wavehtarget') && targetRowText.includes('1'), `Unexpected target row: ${targetRowText}`);

    await page.locator('#tag-prune-unused-btn').click();
    await page.locator('#pg-confirm-dialog[open]').waitFor({ timeout: 8000 });
    const confirmText = await page.locator('#pg-confirm-dialog').innerText();
    assert.ok(confirmText.includes('wavehorphan'), `Confirm dialog should preview orphan tag: ${confirmText}`);
    await page.locator('#pg-confirm-submit').click();
    await waitUntil(async () => !(await page.locator('#management-content').innerText()).includes('wavehorphan'), 'orphan tag pruned');
  });

  await record('Upload modal supports queue reordering and zero-byte preflight dedupe reuse', async () => {
    const { csrf } = await page.evaluate(async () => (await fetch('/api/session')).json());
    // Seed dupPng into the user's library via API
    const seedRes = await page.request.post(`${base}/api/images`, {
      headers: { 'X-CSRF-Token': csrf },
      multipart: {
        'files[]': { name: 'waveh-dup.png', mimeType: 'image/png', buffer: dupBytes },
        title: 'WaveH Preflight Existing',
        visibility: 'public',
        deduplicate: 'false',
      },
    });
    assert.equal(seedRes.status(), 201, `Seed upload failed: ${seedRes.status()}`);

    await page.goto(`${base}/mine`);
    await settled(page, '#top-upload');
    await page.locator('#top-upload').click();
    await settled(page, '#upload-dialog[open] #upload-files');

    await page.locator('#upload-files').setInputFiles([dupPng, secondPng]);
    await waitUntil(async () => (await page.locator('#upload-list .upload-queue-item').count()) === 2, '2 queued items');

    const beforeOrder = await page.locator('#upload-list .upload-file-name').allInnerTexts();
    assert.deepEqual(beforeOrder, ['waveh-dup.png', 'waveh-second.png']);

    await page.locator('#upload-list .upload-queue-item').first().locator('.upload-move-down').click();
    const afterDown = await page.locator('#upload-list .upload-file-name').allInnerTexts();
    assert.deepEqual(afterDown, ['waveh-second.png', 'waveh-dup.png']);

    await page.locator('#upload-list .upload-queue-item').nth(1).locator('.upload-move-up').click();
    const afterUp = await page.locator('#upload-list .upload-file-name').allInnerTexts();
    assert.deepEqual(afterUp, ['waveh-dup.png', 'waveh-second.png']);

    // Remove second unique file so only the duplicate remains for zero-byte test
    await page.locator('#upload-list .upload-queue-item').nth(1).locator('.remove').click();
    await waitUntil(async () => (await page.locator('#upload-list .upload-queue-item').count()) === 1, '1 queued dup item');

    let preflightCalls = 0;
    let imagePostCalls = 0;
    const onRequest = (req) => {
      const url = new URL(req.url());
      if (req.method() === 'POST' && url.pathname === '/api/uploads/preflight') preflightCalls += 1;
      if (req.method() === 'POST' && url.pathname === '/api/images') imagePostCalls += 1;
    };
    page.on('request', onRequest);

    await page.locator('#upload-preflight-dedupe').check();
    await page.locator('#upload-submit').click();
    await page.locator('#upload-results .upload-preflight-badge').waitFor({ timeout: 12000 });
    page.off('request', onRequest);

    assert.equal(preflightCalls, 1, `Expected 1 preflight call, got ${preflightCalls}`);
    assert.equal(imagePostCalls, 0, `Expected 0 POST /api/images calls (zero bytes uploaded), got ${imagePostCalls}`);
    const badgeText = await page.locator('#upload-results .upload-preflight-badge').first().innerText();
    assert.ok(badgeText.includes('秒传复用'), `Unexpected preflight badge text: ${badgeText}`);

    await checkResponsiveThemes(page, 'upload-preflight-modal');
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
