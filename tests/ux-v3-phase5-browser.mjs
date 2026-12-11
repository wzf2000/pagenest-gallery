#!/usr/bin/env node
// Phase 5 Playwright browser E2E verification:
// - Isolated server with ai_tagging=true + local mock OpenAI-compatible Vision HTTP server
// - /manage/ai configuration form (endpoint, model, encrypted API key, allow_loopback, tasks), backfill, job queue table (1440/390 Light & Dark zero overflow)
// - Upload fresh screenshot PNG -> Lightbox Split Inspector #viewer-ai-analyze trigger -> run bin/ai-worker.php -> display #viewer-ai-caption & #viewer-ai-ocr
// - /search/images searching extracted OCR Chinese & English words hits target image via FTS5
// - 0 Page/Console/CSP/HTTP errors.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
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
  const server = createNetServer();
  await new Promise((resolvePromise, reject) => server.listen(0, '127.0.0.1', resolvePromise).once('error', reject));
  const { port } = server.address();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  return port;
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv3-phase5-'));
const runtimeDir = join(scratch, 'runtime');
const assetsDir = join(scratch, 'assets');
await mkdir(assetsDir, { recursive: true });
let phpServer = null;
let mockAiServer = null;
let browser = null;
let serverLog = '';
let currentStep = 'setup';

const checks = [];
const pageErrors = [];
const consoleErrors = [];
const cspErrors = [];
const httpErrors = [];
const aiRequests = [];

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
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 1440 light`);

  await setTheme(page, 'dark');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 1440 dark`);

  await page.setViewportSize({ width: 390, height: 844 });
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 390 dark`);

  await setTheme(page, 'light');
  await settled(page, readySelector);
  await assertNoOverflow(page, `${labelPrefix} 390 light`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await settled(page, readySelector);
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  // 1. Seed synthetic fixture & promote ux12_viewer to admin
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

  // Create a synthetic PNG file to upload cleanly
  const sampleShotPath = join(assetsDir, 'invoice-capture.png');
  execFileSync(phpBin, [
    '-r',
    '$im=imagecreatetruecolor(320,200);imagefill($im,0,0,imagecolorallocate($im,44,88,68));imagepng($im,$argv[1]);imagedestroy($im);',
    sampleShotPath,
  ]);

  // 2. Start local mock OpenAI-compatible Vision HTTP server
  mockAiServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      aiRequests.push({ url: req.url, auth: req.headers.authorization || '', model: parsed?.model || '' });
      const body = JSON.stringify({
        id: 'chatcmpl-e2e-phase5',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                caption: 'Forest Pine Workspace Dashboard Capture',
                tags: ['dashboard', 'receipt', 'e2e-ai'],
                ocr_text: '账单核销截图\nOCR_SENTINEL_2026\nTotal: $420.00',
              }),
            },
          },
        ],
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    });
  });
  await new Promise((resolvePromise) => mockAiServer.listen(0, '127.0.0.1', resolvePromise));
  const mockPort = mockAiServer.address().port;

  // 3. Start PHP server with ai_tagging=true
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const serverFeatures = JSON.stringify({ ai_tagging: true });
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=20M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    {
      cwd: root,
      env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'split', APP_FEATURES: serverFeatures },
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

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  attachObservers(page);

  await record('Login as admin ux12_viewer', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');
  });

  await record('/manage/ai configuration form, backfill & job table + 1440/390 Light/Dark zero overflow', async () => {
    await page.goto(`${base}/manage/ai`);
    await settled(page, '#ai-config-form');
    assert.equal(await page.locator('.pg-settings-nav a[href="/manage/ai"]').isVisible(), true);

    await page.locator('#ai-endpoint-url').fill(`http://127.0.0.1:${mockPort}/v1/chat/completions`);
    await page.locator('#ai-model').fill('mock-vision-e2e');
    await page.locator('#ai-api-key').fill('sk-e2e-phase5-secret');
    await page.locator('#ai-allow-loopback').check();
    await page.locator('#ai-auto-on-upload').uncheck();
    await page.locator('#ai-config-save').click();

    await waitUntil(async () => (await page.locator('#ai-key-status').innerText()).includes('已配置加密密钥'), 'encrypted key status badge');
    assert.equal(await page.locator('#ai-api-key').inputValue(), '', 'API key input must clear after saving');

    await page.locator('#ai-backfill-limit').selectOption('20');
    await page.locator('#ai-backfill-btn').click();
    await settled(page, '#ai-jobs-table tbody tr');
    const backfillMsg = await page.locator('#ai-backfill-result').innerText();
    assert.ok(backfillMsg.includes('已入队'), `Expected backfill status message, got "${backfillMsg}"`);

    await checkResponsiveThemes(page, '#ai-jobs-table tbody tr', '/manage/ai');
  });

  let uploadedId = '';
  await record('Upload fresh screenshot PNG (auto_on_upload=false) & trigger #viewer-ai-analyze in Lightbox', async () => {
    await page.locator('#top-upload').click();
    await settled(page, '#upload-dialog[open] #upload-files');
    await page.locator('#upload-files').setInputFiles([sampleShotPath]);
    await waitUntil(async () => (await page.locator('#upload-list .upload-queue-item').count()) === 1, 'queued upload file');

    const uploadRespPromise = page.waitForResponse((res) => res.url().endsWith('/api/images') && res.request().method() === 'POST');
    await page.locator('#upload-submit').click();
    const uploadResp = await uploadRespPromise;
    assert.equal(uploadResp.status(), 201);
    const payload = await uploadResp.json();
    uploadedId = payload.items[0].id;
    assert.ok(/^[a-f0-9]{20}$/.test(uploadedId));

    await page.locator('#upload-dialog .close-button').click();
    await page.goto(`${base}/mine`);
    await settled(page, `#listing-grid .image-card[data-id="${uploadedId}"] .image-card-link`);
    await page.locator(`#listing-grid .image-card[data-id="${uploadedId}"] .image-card-link`).click();
    await settled(page, '#listing-viewer[open] #viewer-ai-analyze');

    const analyzeRespPromise = page.waitForResponse((res) => res.url().endsWith(`/api/images/${uploadedId}/ai-analyze`) && res.request().method() === 'POST');
    await page.locator('#listing-viewer[open] #viewer-ai-analyze').click();
    const analyzeResp = await analyzeRespPromise;
    assert.equal(analyzeResp.status(), 201);

    await waitUntil(async () => (await page.locator('#listing-viewer[open] #viewer-ai-status').innerText()).includes('排队分析中'), 'queued AI badge');
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#listing-viewer[open]').count()) === 0, 'close listing viewer');
  });

  await record('Run bin/ai-worker.php & verify Lightbox displays ai_caption & ocr_text + FTS5 /search/images hit', async () => {
    const { stdout: workerStdout } = await execFileAsync(
      phpBin,
      [join(root, 'bin/ai-worker.php'), `--var=${runtimeDir}`, '--limit=50'],
      {
        encoding: 'utf8',
        env: { ...process.env, APP_FEATURES: serverFeatures },
      },
    );
    const workerOut = JSON.parse(workerStdout);
    assert.equal(workerOut.ok, true);
    assert.ok(workerOut.done >= 1, `Expected worker done >= 1, got ${JSON.stringify(workerOut)}`);
    assert.ok(aiRequests.length >= 1 && aiRequests[0].auth === 'Bearer sk-e2e-phase5-secret');

    // Reopen image in Lightbox -> Split Inspector shows ai_caption & ocr_text
    await page.reload();
    await settled(page, `#listing-grid .image-card[data-id="${uploadedId}"] .image-card-link`);
    await page.locator(`#listing-grid .image-card[data-id="${uploadedId}"] .image-card-link`).click();
    await settled(page, '#listing-viewer[open] #viewer-ai-caption');
    const captionText = await page.locator('#listing-viewer[open] #viewer-ai-caption').innerText();
    const ocrText = await page.locator('#listing-viewer[open] #viewer-ai-ocr').innerText();
    assert.ok(captionText.includes('Forest Pine Workspace Dashboard Capture'), captionText);
    assert.ok(ocrText.includes('OCR_SENTINEL_2026') && ocrText.includes('账单核销截图'), ocrText);
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#listing-viewer[open]').count()) === 0, 'close listing viewer');

    // Verify FTS5 OCR search in /search/images hits target image
    await page.goto(`${base}/search/images`);
    await settled(page, '#advanced-search-form');
    await page.locator('#advanced-search-form input[name="q"]').fill('OCR_SENTINEL_2026');
    await page.locator('#advanced-search-form button[type="submit"]').click();
    await settled(page, `#listing-grid .image-card[data-id="${uploadedId}"]`);

    // Verify Chinese OCR query also hits target image
    await page.locator('#advanced-search-form input[name="q"]').fill('账单核销截图');
    await page.locator('#advanced-search-form button[type="submit"]').click();
    await settled(page, `#listing-grid .image-card[data-id="${uploadedId}"]`);

    // Verify /manage/ai shows done state in queue table
    await page.goto(`${base}/manage/ai`);
    await settled(page, '#ai-jobs-table tbody tr[data-ai-job-state="done"]');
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
  if (mockAiServer) mockAiServer.close();
  await rm(scratch, { recursive: true, force: true });
}
