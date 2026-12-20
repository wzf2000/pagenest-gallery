#!/usr/bin/env node
// Wave K Playwright browser E2E verification:
// 1. Verifies gallery cards inject valid dominant_color / palette LQIP placeholders.
// 2. Verifies animated GIF card displays static poster + GIF badge and toggles playback on click.
// 3. Verifies Lightbox EXIF Camera/Lens fields are clickable and navigate to /search/images?q=camera:... / lens:...
// 4. Verifies Admin /manage/diagnostics retry-queue & backup download button, /manage/audit export buttons,
//    and /manage/webhooks failed delivery retry button.
// 5. Verifies light/dark themes and 1440/390 viewports with 0 pageErrors/consoleErrors/cspErrors/httpErrors.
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

const scratch = await mkdtemp(join('/tmp', 'pg-uxv41-'));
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

function seedFixtureData(runtimePath, firstImageId) {
  const phpCode = `
    $db = new PDO('sqlite:' . $argv[1] . '/gallery.sqlite');
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->exec("UPDATE users SET role = 'admin' WHERE username = 'ux12_viewer'");
    $uid = (string) $db->query("SELECT id FROM users WHERE username = 'ux12_viewer'")->fetchColumn();
    $now = '2026-12-20T00:00:00Z';
    $exif = json_encode(['make' => 'SONY', 'model' => 'ILCE-7M4', 'lens_model' => 'FE 35mm F1.4 GM', 'focal_length' => '35 mm']);
    $pal = json_encode(['#2f6f4e', '#c9a66b', '#1b2620']);
    $stmt = $db->prepare("UPDATE images SET dominant_color = '#2f6f4e', palette_json = ?, exif_mode = 'preserve', exif_json = ? WHERE id = ?");
    $stmt->execute([$pal, $exif, $argv[2]]);

    // Seed a real GIF card with separate static poster derivatives.
    $gifId = str_repeat('d', 20);
    $dir = $argv[1] . '/media/2026/12/20';
    if (!is_dir($dir)) mkdir($dir, 0700, true);
    $gifOrig = $dir . '/' . $gifId . '.gif';
    $gifMd = $dir . '/' . $gifId . '.md.png';
    $gifTh = $dir . '/' . $gifId . '.th.png';
    $im = imagecreatetruecolor(120, 90);
    imagefill($im, 0, 0, imagecolorallocate($im, 72, 120, 98));
    imagegif($im, $gifOrig);
    imagepng($im, $gifMd);
    imagepng($im, $gifTh);
    imagedestroy($im);
    $db->prepare("INSERT INTO images (id, user_id, album_id, title, description, filename, mime, extension, width, height, size, sha256, visibility, original_path, thumb_path, medium_path, dominant_color, palette_json, created_at, updated_at, sensitive, moderation_status) VALUES (?, ?, NULL, 'Animated Wave K Sample', '', 'wavek.gif', 'image/gif', 'gif', 120, 90, ?, ?, 'public', ?, ?, ?, '#487862', ?, '2026-12-20T00:01:00Z', '2026-12-20T00:01:00Z', 0, 'approved')")
      ->execute([
        $gifId,
        $uid,
        filesize($gifOrig),
        hash_file('sha256', $gifOrig),
        '2026/12/20/' . $gifId . '.gif',
        '2026/12/20/' . $gifId . '.th.png',
        '2026/12/20/' . $gifId . '.md.png',
        json_encode(['#487862', '#1f362c']),
      ]);

    $db->prepare("INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) VALUES (?, ?, ?, ?, 'failed', 3, ?, 'upstream 502', ?, ?)")
      ->execute([str_repeat('c', 20), $argv[2], $uid, json_encode(['caption']), $now, $now, $now]);
  `;
  execFileSync(phpBin, ['-r', phpCode, runtimePath, firstImageId], { stdio: ['ignore', 'pipe', 'pipe'] });
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(await readFile(join(runtimeDir, 'fixture.json'), 'utf8'));
  const firstImageId = fixtureMeta.image_id;
  assert.ok(typeof firstImageId === 'string' && /^[a-f0-9]{20}$/.test(firstImageId), `Missing image_id in fixture.json: ${JSON.stringify(Object.keys(fixtureMeta))}`);
  const gifImageId = 'd'.repeat(20);
  const failedDeliveryId = 'b'.repeat(20);
  seedFixtureData(runtimeDir, firstImageId);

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

  await record('Login as promoted admin fixture user', async () => {
    await login(page, base, fixtureMeta.username, fixtureMeta.password);
  });

  await record('Seed encrypted webhook and failed delivery via API', async () => {
    const hookId = await page.evaluate(async () => {
      const ses = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const res = await fetch('/api/manage/webhooks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': ses.csrf },
        body: JSON.stringify({
          name: 'Wave K Hook',
          provider: 'custom',
          url: 'https://hooks.example.com/wavek',
          events: ['image.uploaded'],
          enabled: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(JSON.stringify(json));
      return json.webhook.id;
    });
    const phpInsert = `
      $db = new PDO('sqlite:' . $argv[1] . '/gallery.sqlite');
      $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
      $db->prepare("INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at, sent_at) VALUES (?, ?, 'image.uploaded', '{}', 'failed', 5, '2026-12-20T00:00:00Z', 'timeout', '2026-12-20T00:00:00Z', NULL)")
        ->execute([$argv[2], $argv[3]]);
    `;
    execFileSync(phpBin, ['-r', phpInsert, runtimeDir, failedDeliveryId, hookId], { stdio: ['ignore', 'pipe', 'pipe'] });
  });

  await record('Gallery card injects valid dominant_color / palette LQIP placeholder and GIF poster toggle', async () => {
    await page.goto(`${base}/explore/recent`);
    await settled(page, `.image-card[data-id="${firstImageId}"]`);
    const lqip = await page.locator(`.image-card[data-id="${firstImageId}"]`).evaluate((node) => ({
      mode: node.dataset.lqip,
      bgColor: node.style.backgroundColor,
      bgImage: node.style.backgroundImage,
    }));
    assert.equal(lqip.mode, 'palette', `Expected palette LQIP mode: ${JSON.stringify(lqip)}`);
    assert.ok(lqip.bgImage.includes('linear-gradient'), `Expected gradient placeholder: ${JSON.stringify(lqip)}`);

    const gifCard = page.locator(`.image-card[data-id="${gifImageId}"]`);
    await gifCard.waitFor({ timeout: 10000 });
    const badge = gifCard.locator('.animated-badge');
    assert.equal((await badge.innerText()).trim(), 'GIF');
    const initialSrc = await gifCard.locator('img').getAttribute('src');
    assert.ok(initialSrc && initialSrc.includes('/medium'), `Expected static poster initially, got: ${initialSrc}`);
    await badge.click();
    assert.equal(await badge.getAttribute('aria-pressed'), 'true');
    const playingSrc = await gifCard.locator('img').getAttribute('src');
    assert.ok(playingSrc && playingSrc.includes('/original'), `Expected animated original on toggle, got: ${playingSrc}`);
    await badge.click();
    assert.equal(await badge.getAttribute('aria-pressed'), 'false');

    await checkResponsiveThemes(page, 'explore-lqip-gif');
  });

  await record('Lightbox EXIF camera/lens links close viewer and navigate to filtered search', async () => {
    await page.locator(`.image-card[data-id="${firstImageId}"] .image-card-link`).click();
    await settled(page, '.exif-filter-link[data-exif-filter="lens"]');
    const camBtn = page.locator('.exif-filter-link[data-exif-filter="camera"]').first();
    const lensBtn = page.locator('.exif-filter-link[data-exif-filter="lens"]').first();
    assert.ok((await camBtn.innerText()).includes('ILCE-7M4'));
    assert.ok((await lensBtn.innerText()).includes('FE 35mm F1.4 GM'));
    await lensBtn.click();
    await waitUntil(() => new URL(page.url()).pathname === '/search/images', 'navigated to /search/images');
    const qParam = new URL(page.url()).searchParams.get('q') || '';
    assert.ok(qParam.includes('lens:'), `Expected lens: query param, got: ${qParam}`);
    await settled(page, '#listing-grid .image-card');
    assert.ok(await page.locator(`.image-card[data-id="${firstImageId}"]`).count() >= 1);
  });

  await record('Admin /manage/diagnostics retry queue and backup download button', async () => {
    await page.goto(`${base}/manage/diagnostics`);
    await settled(page, '#diagnostics-backup-btn');
    await settled(page, '[data-retry-queue="ai_jobs"]');
    await checkResponsiveThemes(page, 'manage-diagnostics-wavek');
    await page.locator('[data-retry-queue="ai_jobs"]').click();
    await waitUntil(async () => (await page.locator('[data-retry-queue="ai_jobs"]').count()) === 0, 'ai_jobs retry button cleared after reset');
  });

  await record('Admin /manage/audit export CSV and JSON buttons', async () => {
    await page.goto(`${base}/manage/audit`);
    await settled(page, '#audit-export-csv-btn');
    await settled(page, '#audit-export-json-btn');
    await checkResponsiveThemes(page, 'manage-audit-wavek');
  });

  await record('Admin /manage/webhooks failed delivery retry button', async () => {
    await page.goto(`${base}/manage/webhooks`);
    await settled(page, `[data-retry-delivery="${'b'.repeat(20)}"]`);
    await checkResponsiveThemes(page, 'manage-webhooks-wavek');
    await page.locator(`[data-retry-delivery="${'b'.repeat(20)}"]`).click();
    await waitUntil(async () => (await page.locator(`[data-retry-delivery="${'b'.repeat(20)}"]`).count()) === 0, 'failed webhook delivery retried');
  });

  await ctx.close();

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
