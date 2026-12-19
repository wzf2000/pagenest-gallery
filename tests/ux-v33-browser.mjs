#!/usr/bin/env node
// Wave C Playwright browser E2E verification:
// 1. /search/images quick color swatch dot click + Save as Smart Album (#save-smart-album-btn) -> /smart-album/:id
// 2. Lightbox favorite button (#viewer-favorite-btn) & 's' hotkey + /mine?favorite=1 + #viewer-similar-strip
// 3. /settings/storage near-duplicates panel (#near-duplicates-card)
// 4. Owned album manual reorder (#album-reorder-toggle -> move -> #album-reorder-save -> reload persists)
// 5. 1440px / 390px Light & Dark zero horizontal overflow, 0 Page/Console/CSP/HTTP errors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv33-'));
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

  const genPhp = `
    $out = $argv[1];
    $make = function($file, $variant) {
      $w=320; $h=220; $im=imagecreatetruecolor($w,$h);
      for($y=0;$y<$h;$y++) for($x=0;$x<$w;$x++) {
        if ($variant==='red') { $r=220;$g=40;$b=44; }
        elseif ($variant==='blue') { $r=36;$g=98;$b=225; }
        else { $r=(int)(($x/$w)*200+20); $g=(int)(($y/$h)*180+30); $b=(int)((($x+$y)%90)/90*150+40); }
        imagesetpixel($im,$x,$y,imagecolorallocate($im,$r,$g,$b));
      }
      if ($variant==='base' || $variant==='tweak') {
        imagefilledrectangle($im,40,35,135,130,imagecolorallocate($im,250,225,110));
        imagefilledellipse($im,230,85,80,75,imagecolorallocate($im,28,65,120));
      }
      if ($variant==='tweak') imagefilledrectangle($im,$w-14,$h-14,$w-2,$h-2,imagecolorallocate($im,240,240,240));
      imagepng($im,$file); imagedestroy($im);
    };
    $make($out.'/red.png','red');
    $make($out.'/blue.png','blue');
    $make($out.'/base.png','base');
    $make($out.'/tweak.png','tweak');
  `;
  execFileSync(phpBin, ['-r', genPhp, assetsDir]);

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

  await record('Login and upload Wave C color & near-duplicate images', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');

    const redB64 = (await readFile(join(assetsDir, 'red.png'))).toString('base64');
    const blueB64 = (await readFile(join(assetsDir, 'blue.png'))).toString('base64');
    const baseB64 = (await readFile(join(assetsDir, 'base.png'))).toString('base64');
    const tweakB64 = (await readFile(join(assetsDir, 'tweak.png'))).toString('base64');

    const uploaded = await page.evaluate(async ({ redB64, blueB64, baseB64, tweakB64 }) => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const albRes = await fetch('/api/albums', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: JSON.stringify({ title: 'Wave C Reorder', visibility: 'public' }),
      }).then((r) => r.json());
      const albumId = albRes.album.id;
      const uploadOne = async (b64, name, title) => {
        const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const fd = new FormData();
        fd.append('files[]', new File([bin], name, { type: 'image/png' }));
        fd.append('title', title);
        fd.append('album_id', albumId);
        fd.append('visibility', 'public');
        fd.append('deduplicate', 'false');
        const res = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': session.csrf }, body: fd }).then((r) => r.json());
        return res.items[0];
      };
      const red = await uploadOne(redB64, 'wc-red.png', 'WC Red');
      const blue = await uploadOne(blueB64, 'wc-blue.png', 'WC Blue');
      const sceneA = await uploadOne(baseB64, 'wc-base.png', 'WC Scene Base');
      const sceneB = await uploadOne(tweakB64, 'wc-tweak.png', 'WC Scene Tweak');
      return { albumId, red, blue, sceneA, sceneB };
    }, { redB64, blueB64, baseB64, tweakB64 });

    globalThis.__wcData = uploaded;
    assert.ok(uploaded.albumId && uploaded.red?.id && uploaded.sceneA?.id && uploaded.sceneB?.id);
  });

  const wc = globalThis.__wcData;

  await record('/search/images color swatch bar + save Smart Album -> /smart-album/:id', async () => {
    await page.goto(`${base}/search/images`);
    await settled(page, '#search-color-filter-bar');
    await checkResponsiveThemes(page, 'search-images');

    await page.locator('#search-color-filter-bar [data-color="red"]').click();
    await waitUntil(() => new URL(page.url()).searchParams.get('q')?.includes('color:red'), 'color:red URL');
    await settled(page, '#listing-grid .image-card');
    const cardIds = await page.locator('#listing-grid .image-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    assert.ok(cardIds.includes(wc.red.id), `Expected red image ${wc.red.id} in ${JSON.stringify(cardIds)}`);
    assert.ok(!cardIds.includes(wc.blue.id), `Did not expect blue image ${wc.blue.id} in red search`);

    await page.locator('#save-smart-album-btn').click();
    await page.locator('#smart-album-dialog[open] #smart-album-title-input').waitFor({ timeout: 10000 });
    await page.locator('#smart-album-title-input').fill('Crimson Smart Album');
    await page.locator('#smart-album-submit').click();
    await waitUntil(() => /^\/smart-album\/[a-f0-9]{20}$/.test(new URL(page.url()).pathname), 'redirect to smart album');
    await settled(page, '#listing-grid .image-card');
    await checkResponsiveThemes(page, 'smart-album-detail');
    const saIds = await page.locator('#listing-grid .image-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    assert.ok(saIds.includes(wc.red.id), 'Smart album dynamically includes red image');
  });

  await record('Lightbox favorite star (#viewer-favorite-btn + s hotkey), /mine?favorite=1, and #viewer-similar-strip', async () => {
    await page.goto(`${base}/image/${wc.sceneA.id}`);
    await settled(page, '#viewer-favorite-btn');
    await page.locator('#viewer-similar-strip').waitFor({ timeout: 10000 });
    await waitUntil(async () => (await page.locator('#viewer-similar-strip .inspector-similar-tile').count()) >= 1, 'similar thumbnail rendered');

    assert.equal(await page.locator('#viewer-favorite-btn').getAttribute('aria-pressed'), 'false');
    await page.locator('#viewer-favorite-btn').click();
    await waitUntil(async () => (await page.locator('#viewer-favorite-btn').getAttribute('aria-pressed')) === 'true', 'favorite toggled on');

    // Toggle off and back on via keyboard shortcut 's'
    await page.keyboard.press('s');
    await waitUntil(async () => (await page.locator('#viewer-favorite-btn').getAttribute('aria-pressed')) === 'false', 'favorite toggled off by s');
    await page.keyboard.press('s');
    await waitUntil(async () => (await page.locator('#viewer-favorite-btn').getAttribute('aria-pressed')) === 'true', 'favorite toggled on by s');

    await page.goto(`${base}/mine?favorite=1`);
    await settled(page, '#listing-grid .image-card');
    const favIds = await page.locator('#listing-grid .image-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    assert.ok(favIds.includes(wc.sceneA.id), `Expected favorite ${wc.sceneA.id} in /mine?favorite=1`);
  });

  await record('/settings/storage near-duplicates panel (#near-duplicates-card)', async () => {
    await page.goto(`${base}/settings/storage`);
    await settled(page, '#near-duplicates-card');
    await waitUntil(async () => (await page.locator('#near-duplicates-card .pg-near-dup-group').count()) >= 1, 'near duplicate group displayed');
    await checkResponsiveThemes(page, 'settings-storage');
  });

  await record('Owned album manual reorder persists across reload', async () => {
    await page.goto(`${base}/album/${wc.albumId}`);
    await settled(page, '#album-reorder-toggle');
    const beforeIds = await page.locator('#listing-grid .image-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    assert.ok(beforeIds.length >= 2, 'Expected at least 2 images in album');

    await page.locator('#album-reorder-toggle').click();
    await settled(page, '#album-reorder-bar:not([hidden])');
    const secondCard = page.locator('#listing-grid .image-card').nth(1);
    const movedId = await secondCard.getAttribute('data-id');
    await secondCard.locator('.reorder-move-prev').click();

    await page.locator('#album-reorder-save').click();
    await waitUntil(async () => (await page.locator('#album-reorder-bar[hidden]').count()) === 1, 'reorder bar closed after save');
    await page.reload();
    await settled(page, '#listing-grid .image-card');
    const afterIds = await page.locator('#listing-grid .image-card').evaluateAll((els) => els.map((e) => e.dataset.id));
    assert.equal(afterIds[0], movedId, `Expected reordered first image ${movedId}, got ${JSON.stringify(afterIds)}`);
    await checkResponsiveThemes(page, 'album-manual-order');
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
