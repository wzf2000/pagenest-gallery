#!/usr/bin/env node
// Wave F Playwright browser E2E verification:
// 1. /settings/preferences opt-in store_location toggle + persistence across reload
// 2. Upload synthetic EXIF+GPS JPEG (Tokyo) + non-GPS EXIF JPEG (Canon)
// 3. /map offline SVG world map renders with zero external requests & .pg-map-cluster bubble
// 4. Click .pg-map-cluster -> #map-cluster-drawer opens -> click photo -> Lightbox
// 5. Click #viewer-strip-exif-btn -> confirm modal -> EXIF/GPS stripped
// 6. Return to /map -> cluster bubble disappears & empty state renders
// 7. /settings/stats SVG charts render cleanly
// 8. 1440px / 390px Light & Dark zero horizontal overflow, 0 Page/Console/CSP/HTTP errors.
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv36-'));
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
const externalRequests = [];

async function record(label, fn) {
  currentStep = label;
  console.log(`RUN: ${label}`);
  await fn();
  checks.push(label);
}
function attachObservers(target, allowedOrigin) {
  target.on('pageerror', (err) => pageErrors.push({ step: currentStep, message: err.message }));
  target.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to load|Refused to execute|Refused to apply|CSP/i.test(text)) cspErrors.push({ step: currentStep, message: text });
    else if (msg.type() === 'error') consoleErrors.push({ step: currentStep, message: text });
  });
  target.on('response', (res) => {
    if (res.status() >= 400) httpErrors.push({ step: currentStep, status: res.status(), path: new URL(res.url()).pathname });
  });
  target.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return;
    try {
      if (new URL(url).origin !== allowedOrigin) {
        externalRequests.push({ step: currentStep, url });
      }
    } catch {}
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

  // Generate synthetic JPEGs with real binary TIFF EXIF + optional GPS IFD (Tokyo 35.6812N, 139.7671E)
  const genPhp = `
    $out = $argv[1];
    $makeJpeg = function($file, $withGps, $make, $model, $focal, $fnum, $iso, $rgb) {
      $im = imagecreatetruecolor(240, 180);
      imagefill($im, 0, 0, imagecolorallocate($im, $rgb[0], $rgb[1], $rgb[2]));
      imagefilledellipse($im, 120, 90, 96, 72, imagecolorallocate($im, 232, 224, 206));
      ob_start(); imagejpeg($im, null, 92); $base = ob_get_clean(); imagedestroy($im);
      $sos = strpos($base, "\\xff\\xda");
      $com = strpos($base, "\\xff\\xfe");
      if ($com !== false && $com < $sos) {
        $len = unpack('n', substr($base, $com + 2, 2))[1];
        $base = substr_replace($base, '', $com, $len + 2);
      }
      $s = fn($n) => pack('v', $n);
      $l = fn($n) => pack('V', $n);
      $entry = fn($tag, $typ, $cnt, $val) => $s($tag).$s($typ).$l($cnt).str_pad($val, 4, "\\0");
      $pool = '';
      $ifd0Count = $withGps ? 5 : 4;
      $exifOff = 8 + 2 + $ifd0Count * 12 + 4;
      $gpsOff = $exifOff + 2 + 4 * 12 + 4;
      $baseOff = $withGps ? ($gpsOff + 2 + 4 * 12 + 4) : $gpsOff;
      $add = function($bytes) use (&$pool, $baseOff) { $off = $baseOff + strlen($pool); $pool .= $bytes; return $off; };
      $mkB = $make."\\0"; $mdB = $model."\\0"; $dtB = gmdate('Y:m:d H:i:s')."\\0";
      $mkV = strlen($mkB) <= 4 ? $mkB : $l($add($mkB));
      $mdV = strlen($mdB) <= 4 ? $mdB : $l($add($mdB));
      $dtOff = $add($dtB);
      $fOff = $add($l($fnum[0]).$l($fnum[1]));
      $flOff = $add($l($focal).$l(1));
      $ifd0 = $s($ifd0Count)
        .$entry(0x010F, 2, strlen($mkB), $mkV)
        .$entry(0x0110, 2, strlen($mdB), $mdV)
        .$entry(0x0112, 3, 1, $s(1))
        .$entry(0x8769, 4, 1, $l($exifOff))
        .($withGps ? $entry(0x8825, 4, 1, $l($gpsOff)) : '')
        .$l(0);
      $exifIfd = $s(4)
        .$entry(0x9003, 2, strlen($dtB), $l($dtOff))
        .$entry(0x829D, 5, 1, $l($fOff))
        .$entry(0x8827, 3, 1, $s($iso))
        .$entry(0x920A, 5, 1, $l($flOff))
        .$l(0);
      $gpsIfd = '';
      if ($withGps) {
        $latR = $l(35).$l(1).$l(40).$l(1).$l(523200).$l(10000);
        $lngR = $l(139).$l(1).$l(46).$l(1).$l(15600).$l(10000);
        $latOff = $add($latR);
        $lngOff = $add($lngR);
        $gpsIfd = $s(4)
          .$entry(0x0001, 2, 2, "N\\0\\0\\0")
          .$entry(0x0002, 5, 3, $l($latOff))
          .$entry(0x0003, 2, 2, "E\\0\\0\\0")
          .$entry(0x0004, 5, 3, $l($lngOff))
          .$l(0);
      }
      $tiff = "II".$s(42).$l(8).$ifd0.$exifIfd.$gpsIfd.$pool;
      $payload = "Exif\\0\\0".$tiff;
      $app1 = "\\xff\\xe1".pack('n', strlen($payload) + 2).$payload;
      file_put_contents($file, substr($base, 0, 2).$app1.substr($base, 2));
    };
    $makeJpeg($out.'/tokyo-gps.jpg', true, 'Fujifilm', 'X-T5', 35, [20, 10], 400, [47, 111, 78]);
    $makeJpeg($out.'/canon-exif.jpg', false, 'Canon', 'EOS R5', 85, [18, 10], 200, [184, 90, 58]);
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
  attachObservers(page, base);

  await record('Login and enable store_location at /settings/preferences with reload persistence', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');

    await page.goto(`${base}/settings/preferences`);
    await settled(page, '#preference-store-location');
    assert.equal(await page.locator('#preference-store-location').isChecked(), false, 'store_location must default OFF');
    await checkResponsiveThemes(page, 'settings-preferences');

    await page.locator('#preference-store-location').check();
    const saved = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/account/media-preferences' && res.request().method() === 'PATCH');
    await page.locator('#media-preferences-form button[type="submit"]').click();
    assert.equal((await saved).status(), 200);

    await page.reload();
    await settled(page, '#preference-store-location');
    assert.equal(await page.locator('#preference-store-location').isChecked(), true, 'store_location must persist after reload');
  });

  await record('Upload synthetic GPS+EXIF JPEG and secondary EXIF JPEG', async () => {
    const tokyoB64 = (await readFile(join(assetsDir, 'tokyo-gps.jpg'))).toString('base64');
    const canonB64 = (await readFile(join(assetsDir, 'canon-exif.jpg'))).toString('base64');

    const seeded = await page.evaluate(async ({ tokyoB64, canonB64 }) => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const uploadOne = async (b64, name, title) => {
        const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const fd = new FormData();
        fd.append('files[]', new File([bin], name, { type: 'image/jpeg' }));
        fd.append('title', title);
        fd.append('visibility', 'public');
        fd.append('exif_mode', 'preserve');
        fd.append('deduplicate', 'false');
        const res = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': session.csrf }, body: fd }).then((r) => r.json());
        return res.items[0];
      };
      const tokyo = await uploadOne(tokyoB64, 'tokyo-gps.jpg', 'Tokyo Footprints Frame');
      const canon = await uploadOne(canonB64, 'canon-exif.jpg', 'Studio Canon Frame');
      return { tokyo, canon };
    }, { tokyoB64, canonB64 });

    assert.equal(seeded.tokyo.has_location, true, 'Tokyo upload must record location');
    assert.equal('gps_lat' in seeded.tokyo, false, 'imageView must never expose gps_lat');
    assert.equal('gps_lng' in seeded.tokyo, false, 'imageView must never expose gps_lng');
    assert.equal(seeded.canon.has_location, false);
  });

  await record('Offline SVG world map (/map) renders clusters, opens drawer, and strips EXIF/GPS via Lightbox', async () => {
    await page.goto(`${base}/map`);
    await settled(page, '.pg-map-svg .pg-map-land');
    await page.locator('.pg-map-cluster').first().waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.pg-map-cluster').count(), 1);
    assert.equal((await page.locator('.pg-map-cluster .pg-map-cluster-count').first().textContent()).trim(), '1');
    await checkResponsiveThemes(page, 'map-with-cluster');

    await page.locator('.pg-map-cluster').first().click();
    await page.locator('#map-cluster-drawer:not([hidden]) .pg-map-drawer-card').first().waitFor({ timeout: 10000 });
    await checkResponsiveThemes(page, 'map-drawer-open');

    await page.locator('#map-cluster-drawer .pg-map-drawer-card').first().click();
    await page.locator('#viewer-strip-exif-btn').waitFor({ timeout: 15000 });
    await page.locator('#viewer-location-badge').waitFor({ timeout: 5000 });

    await page.locator('#viewer-strip-exif-btn').click();
    await page.locator('#pg-confirm-dialog[open] #pg-confirm-submit').waitFor({ timeout: 5000 });
    const strippedResp = page.waitForResponse((res) => /\/api\/images\/[a-f0-9]{20}\/strip-exif$/.test(new URL(res.url()).pathname));
    await page.locator('#pg-confirm-submit').click();
    assert.equal((await strippedResp).status(), 200);
    await waitUntil(async () => (await page.locator('#viewer-strip-exif-btn').count()) === 0, 'strip-exif button removed after scrub');

    await page.goto(`${base}/map`);
    await settled(page, '#map-empty-state:not([hidden])');
    assert.equal(await page.locator('.pg-map-cluster').count(), 0, 'cluster bubble must vanish after EXIF/GPS strip');
    await checkResponsiveThemes(page, 'map-empty');
  });

  await record('Photography gear & EXIF stats (/settings/stats) renders inline SVG charts cleanly', async () => {
    await page.goto(`${base}/settings/stats`);
    await settled(page, '.pg-stats-monthly-svg');
    await page.locator('.pg-stats-bar-svg').first().waitFor({ timeout: 10000 });
    const text = await page.locator('#account-settings-content').textContent();
    assert.ok(text.includes('Canon EOS R5'), `Expected Canon EOS R5 in photo stats: ${text.slice(0, 400)}`);
    await checkResponsiveThemes(page, 'settings-stats');
  });

  assert.equal(externalRequests.length, 0, `externalRequests detected (must be zero-tile offline): ${JSON.stringify(externalRequests)}`);
  assert.equal(pageErrors.length, 0, `pageErrors: ${JSON.stringify(pageErrors)}`);
  assert.equal(consoleErrors.length, 0, `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(cspErrors.length, 0, `cspErrors: ${JSON.stringify(cspErrors)}`);
  assert.equal(httpErrors.length, 0, `httpErrors: ${JSON.stringify(httpErrors)}`);

  console.log(JSON.stringify({ ok: true, checks, externalRequests: 0, pageErrors: 0, consoleErrors: 0, cspErrors: 0, httpErrors: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, step: currentStep, message: error.message, externalRequests, pageErrors, consoleErrors, cspErrors, httpErrors, serverLogTail: serverLog.slice(-2000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
