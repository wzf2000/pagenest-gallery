#!/usr/bin/env node
// Phase 4 Playwright browser E2E verification:
// - PWA manifest link & /manifest.webmanifest + /sw.js zero-error registration
// - Client-side pre-upload compression UI (WebP + 1920 + 85%), size reduction assertion, queue savings display, reload persistence & HEIC graceful warning
// - Web Share Target (/upload?shared=1) handoff from CacheStorage into upload queue + immediate cleanup
// - /api-v1 all 6 writing tool config generators (PicGo, Typora, Obsidian, uPic, Raycast, ShareX), Token sync & 1440/390 Light & Dark zero overflow.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv3-phase4-'));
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

  // 1. Seed synthetic fixture
  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));

  // Create a large high-entropy 2400x1600 synthetic PNG so WebP+1920 compression achieves significant byte reduction
  const bigPngPath = join(assetsDir, 'large-photo.png');
  execFileSync(phpBin, [
    '-r',
    `
    $w = 2400; $h = 1600;
    $im = imagecreatetruecolor($w, $h);
    mt_srand(202604);
    for ($y = 0; $y < $h; $y += 4) {
      for ($x = 0; $x < $w; $x += 4) {
        $r = ($x + $y + mt_rand(0, 60)) % 256;
        $g = (($x * 2) + mt_rand(0, 60)) % 256;
        $b = (($y * 2) + mt_rand(0, 60)) % 256;
        $c = imagecolorallocate($im, $r, $g, $b);
        imagefilledrectangle($im, $x, $y, $x + 3, $y + 3, $c);
      }
    }
    imagepng($im, $argv[1], 1);
    imagedestroy($im);
    `,
    bigPngPath,
  ]);
  const bigPngBytes = (await readFile(bigPngPath)).length;
  assert.ok(bigPngBytes > 150000, `Expected synthetic large PNG > 150KB, got ${bigPngBytes}`);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=20M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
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

  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ctx.newPage();
  attachObservers(page);

  await record('Login and verify PWA manifest link, /manifest.webmanifest, and /sw.js registration', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');

    const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
    assert.equal(manifestHref, '/manifest.webmanifest');

    const pwaCheck = await page.evaluate(async () => {
      const mRes = await fetch('/manifest.webmanifest');
      const swRes = await fetch('/sw.js');
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.ready.catch(() => null) : null;
      return {
        manifestStatus: mRes.status,
        manifestType: mRes.headers.get('content-type') || '',
        swStatus: swRes.status,
        swType: swRes.headers.get('content-type') || '',
        swScope: reg?.scope || '',
      };
    });
    assert.equal(pwaCheck.manifestStatus, 200);
    assert.match(pwaCheck.manifestType, /application\/manifest\+json/i);
    assert.equal(pwaCheck.swStatus, 200);
    assert.match(pwaCheck.swType, /application\/javascript/i);
    assert.ok(pwaCheck.swScope.startsWith(base), `Expected active SW scope, got ${pwaCheck.swScope}`);

    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');
  });

  await record('Upload compression UI (WebP + 1920 + 85%), byte savings badge, payload reduction, preference reload & HEIC warning', async () => {
    const sessionCaps = await page.evaluate(async () => (await (await fetch('/api/session')).json()).media_capabilities);
    assert.equal(sessionCaps.heic_server_transcode, false);

    await page.locator('#top-upload').click();
    await settled(page, '#upload-compress-bar');

    // Server AVIF gating check: when server lacks GD AVIF, option[value="avif"] MUST NOT be offered
    if (!sessionCaps.avif) {
      assert.equal(await page.locator('#upload-compress-format option[value="avif"]').count(), 0);
    }

    await page.locator('#upload-compress-format').selectOption('webp');
    await page.locator('#upload-compress-max-edge').selectOption('1920');
    await page.locator('#upload-compress-quality').selectOption('85');

    await page.locator('#upload-files').setInputFiles([bigPngPath]);
    await waitUntil(async () => {
      const text = await page.locator('#upload-list .upload-queue-item .upload-card-compression').first().innerText();
      return text.includes('→') && text.includes('(-') && text.includes('%)');
    }, 'queue compression savings text');

    const savingsText = await page.locator('#upload-list .upload-queue-item .upload-card-compression').first().innerText();
    assert.match(savingsText, /→.*-\d+%/, `Expected before -> after (-X%) badge, got "${savingsText}"`);

    const uploadResponsePromise = page.waitForResponse((res) => res.url().endsWith('/api/images') && res.request().method() === 'POST');
    await page.locator('#upload-submit').click();
    const uploadRes = await uploadResponsePromise;
    assert.equal(uploadRes.status(), 201);
    const uploadedPayload = await uploadRes.json();
    const uploadedItem = uploadedPayload.items[0];
    assert.equal(uploadedItem.mime, 'image/webp');
    assert.equal(uploadedItem.width, 1920);
    assert.equal(uploadedItem.height, 1280);
    assert.ok(uploadedItem.size < bigPngBytes, `Expected compressed size ${uploadedItem.size} < original ${bigPngBytes}`);
    await page.locator('#upload-batch-copy-bar').waitFor({ timeout: 20000 });

    // Close dialog, reload page, reopen upload dialog -> preferences must persist
    await page.locator('#upload-dialog .close-button').click();
    await page.reload();
    await settled(page, '.image-card');

    await page.locator('#top-upload').click();
    await settled(page, '#upload-compress-bar');
    assert.equal(await page.locator('#upload-compress-format').inputValue(), 'webp');
    assert.equal(await page.locator('#upload-compress-max-edge').inputValue(), '1920');
    assert.equal(await page.locator('#upload-compress-quality').inputValue(), '85');

    // Test HEIC unsupported handling without crash in Chromium
    await page.evaluate(() => {
      const dt = new DataTransfer();
      const fakeHeic = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 104, 101, 105, 99, 0, 0, 0, 0, 109, 105, 102, 49, 104, 101, 105, 99]);
      dt.items.add(new File([fakeHeic], 'iphone-shot.heic', { type: 'image/heic' }));
      const input = document.getElementById('upload-files');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.locator('#upload-list .upload-queue-item.is-unsupported .upload-card-compression.is-warning').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#upload-submit').isDisabled(), true, 'Submit must be disabled when unsupported HEIC item is queued');
    await page.locator('#upload-list .upload-queue-item .remove').first().click();
    await waitUntil(async () => (await page.locator('#upload-list .upload-queue-item').count()) === 0, 'HEIC item removed');
    await page.locator('#upload-dialog .close-button').click();
  });

  await record('Web Share Target (/upload?shared=1) reads CacheStorage queue and cleans up immediately', async () => {
    const pngBuf = [...await readFile(bigPngPath)];
    await page.evaluate(async (bytesArr) => {
      const cache = await caches.open('pagenest-share-target-v1');
      const fileBytes = new Uint8Array(bytesArr);
      await cache.put(
        new Request(new URL('/__pagenest_share_target_file__/0', location.origin).href),
        new Response(fileBytes, { headers: { 'Content-Type': 'image/png' } }),
      );
      await cache.put(
        new Request(new URL('/__pagenest_share_target_meta__', location.origin).href),
        new Response(JSON.stringify({
          createdAt: Date.now(),
          title: 'Shared Mobile Capture',
          files: [{ path: '/__pagenest_share_target_file__/0', name: 'shared-mobile.png', type: 'image/png', size: fileBytes.length, lastModified: Date.now() }],
        }), { headers: { 'Content-Type': 'application/json' } }),
      );
    }, pngBuf);

    await page.goto(`${base}/upload?shared=1`);
    await settled(page, '#upload-dialog[open] #upload-list .upload-queue-item');
    const nameText = await page.locator('#upload-list .upload-file-name').first().innerText();
    assert.equal(nameText, 'shared-mobile.png');
    assert.equal(await page.evaluate(() => caches.has('pagenest-share-target-v1')), false, 'Share target cache must be cleared after reading');

    // Clear queue cleanly before closing
    await page.locator('#upload-clear').click();
    await waitUntil(async () => (await page.locator('#upload-list .upload-queue-item').count()) === 0, 'clear shared queue');
    await page.locator('#upload-dialog .close-button').click();
  });

  await record('/api-v1 Writing Tool Config Generators (all 6 tabs, token sync, copy & 1440/390 Light/Dark)', async () => {
    await page.goto(`${base}/api-v1`);
    await settled(page, '#tool-configs-panel #tool-config-output');
    await page.locator('#key-form #key-album option[value="' + fixtureMeta.primary_album_id + '"]').waitFor({ state: 'attached', timeout: 15000 });

    await page.locator('#key-name').fill('phase4-writer-token');
    await page.locator('#key-album').selectOption(fixtureMeta.primary_album_id);
    await page.locator('#key-form button[type="submit"]').click();
    await settled(page, '#key-secret .secret-output');
    const createdToken = (await page.locator('#key-secret .secret-output').innerText()).trim();
    assert.ok(createdToken.startsWith('gw_'));

    await waitUntil(async () => (await page.locator('#tool-config-token').inputValue()) === createdToken, 'auto-fill created token into generator');

    for (const toolId of ['picgo', 'typora', 'obsidian', 'upic', 'raycast', 'sharex']) {
      await page.locator(`#tool-configs-panel .pg-tool-tab[data-tool="${toolId}"]`).click();
      const output = await page.locator('#tool-config-output').inputValue();
      assert.ok(output.includes(base), `${toolId} output must include origin ${base}`);
      assert.ok(output.includes(createdToken), `${toolId} output must include created token`);
      assert.ok(output.includes(fixtureMeta.primary_album_id), `${toolId} output must include album ID`);
      if (['picgo', 'obsidian', 'upic', 'sharex'].includes(toolId)) {
        JSON.parse(output);
      }
    }

    await page.locator('#tool-config-copy').click();
    await checkResponsiveThemes(page, '#tool-configs-panel #tool-config-output', '/api-v1');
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
