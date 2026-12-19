#!/usr/bin/env node
// Wave E Playwright browser E2E verification:
// 1. Full-screen ambient slideshow (#album-slideshow-btn -> #slideshow-dialog -> next / pause / play / Esc)
// 2. Dual-image curtain split & side-by-side compare (/mine -> select 2 -> #bulk-compare-btn -> #compare-dialog -> slider -> side mode diff)
// 3. Frameless blog embed widget (/embed/s/:token?theme=dark&layout=grid) + iframe snippet generator in share modal
// 4. Brand accent theme customizer (/manage/display -> terracotta -> live --pg-accent update -> reload persists -> restore forest)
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv35-'));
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

  // Promote fixture user to admin so /manage/display can be exercised.
  execFileSync(phpBin, [
    '-r',
    '$db = new SQLite3($argv[1]); $stmt = $db->prepare("UPDATE users SET role = \'admin\' WHERE username = :u"); $stmt->bindValue(":u", $argv[2]); $stmt->execute();',
    join(runtimeDir, 'gallery.sqlite'),
    fixtureMeta.username,
  ]);

  const genPhp = `
    $out = $argv[1];
    $make = function($file, $variant) {
      $w=360; $h=240; $im=imagecreatetruecolor($w,$h);
      for($y=0;$y<$h;$y++) for($x=0;$x<$w;$x++) {
        if ($variant==='a') { $r=196;$g=92;$b=62; }
        elseif ($variant==='b') { $r=47;$g=111;$b=78; }
        else { $r=59;$g=85;$b=110; }
        imagesetpixel($im,$x,$y,imagecolorallocate($im,$r,$g,$b));
      }
      imagefilledellipse($im, 180, 120, 140, 100, imagecolorallocate($im, 240, 232, 210));
      imagepng($im,$file); imagedestroy($im);
    };
    $make($out.'/a.png','a');
    $make($out.'/b.png','b');
    $make($out.'/c.png','c');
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

  await record('Login and seed Wave E album + passwordless share link', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');

    const aB64 = (await readFile(join(assetsDir, 'a.png'))).toString('base64');
    const bB64 = (await readFile(join(assetsDir, 'b.png'))).toString('base64');
    const cB64 = (await readFile(join(assetsDir, 'c.png'))).toString('base64');

    const seeded = await page.evaluate(async ({ aB64, bB64, cB64 }) => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const albRes = await fetch('/api/albums', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: JSON.stringify({ title: 'Wave E Showcase', visibility: 'public' }),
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
      const imgA = await uploadOne(aB64, 'we-a.png', 'Editorial Frame A');
      const imgB = await uploadOne(bB64, 'we-b.png', 'Editorial Frame B');
      const imgC = await uploadOne(cB64, 'we-c.png', 'Editorial Frame C');
      const shareRes = await fetch('/api/shares', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: JSON.stringify({ target_type: 'album', target_id: albumId, label: 'Blog Embed Share', allow_download: false }),
      }).then((r) => r.json());
      return { albumId, shareToken: shareRes.share.token, imgA, imgB, imgC };
    }, { aB64, bB64, cB64 });

    globalThis.__weData = seeded;
    assert.ok(seeded.albumId && seeded.shareToken && seeded.imgA?.id && seeded.imgB?.id && seeded.imgC?.id);
  });

  const we = globalThis.__weData;

  await record('Full-screen ambient slideshow (#album-slideshow-btn -> #slideshow-dialog)', async () => {
    await page.goto(`${base}/album/${we.albumId}`);
    await settled(page, '#album-slideshow-btn');

    await page.locator('#album-slideshow-btn').click();
    await page.locator('#slideshow-dialog[open]').waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#slideshow-counter').textContent(), '1 / 3');

    await page.locator('#slideshow-next-btn').click();
    await waitUntil(async () => (await page.locator('#slideshow-counter').textContent()) === '2 / 3', 'slideshow next slide');

    const playBtn = page.locator('#slideshow-play-btn');
    await playBtn.click();
    assert.equal(await playBtn.getAttribute('aria-pressed'), 'false');
    await playBtn.click();
    assert.equal(await playBtn.getAttribute('aria-pressed'), 'true');

    await checkResponsiveThemes(page, 'slideshow-dialog');
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#slideshow-dialog[open]').count()) === 0, 'slideshow closed via Escape');
  });

  await record('Dual-image curtain split & side-by-side compare (/mine -> #bulk-compare-btn -> #compare-dialog)', async () => {
    await page.goto(`${base}/mine`);
    await settled(page, '#selection-toggle');
    await page.locator('#selection-toggle').click();
    await settled(page, '#bulk-toolbar:not([hidden]) #bulk-compare-btn');

    assert.equal(await page.locator('#bulk-compare-btn').isDisabled(), true, 'compare button disabled with 0 selected');
    const checksInput = page.locator('#listing-grid .image-card input[data-image-id]');
    await checksInput.nth(0).check();
    assert.equal(await page.locator('#bulk-compare-btn').isDisabled(), true, 'compare button disabled with 1 selected');
    await checksInput.nth(1).check();
    await waitUntil(async () => (await page.locator('#bulk-compare-btn').isDisabled()) === false, 'compare button enabled with 2 selected');

    await page.locator('#bulk-compare-btn').click();
    await page.locator('#compare-dialog[open]').waitFor({ timeout: 10000 });

    await page.locator('#compare-split-range').fill('72');
    await page.locator('#compare-split-range').dispatchEvent('input');
    const splitVal = await page.locator('#compare-curtain-stage').evaluate((el) => el.style.getPropertyValue('--split'));
    assert.equal(splitVal, '72%');

    await page.locator('#compare-mode-side').click();
    await page.locator('.pg-compare-table tr').first().waitFor({ timeout: 5000 });
    assert.ok((await page.locator('.pg-compare-table tbody tr').count()) >= 4);

    await checkResponsiveThemes(page, 'compare-dialog');
    await page.keyboard.press('Escape');
    await waitUntil(async () => (await page.locator('#compare-dialog[open]').count()) === 0, 'compare dialog closed');
  });

  await record('Share modal iframe snippet generator + frameless /embed/s/:token rendering', async () => {
    await page.goto(`${base}/album/${we.albumId}`);
    await settled(page, '#album-share-links');
    await page.locator('#album-share-links').click();
    await page.locator('#share-manager-dialog[open] .pg-share-album-embed .pg-share-embed-code').waitFor({ timeout: 10000 });
    const albumCode = await page.locator('.pg-share-album-embed .pg-share-embed-code').inputValue();
    assert.ok(albumCode.includes(`/embed/album/${we.albumId}`), `Expected album embed URL in ${albumCode}`);

    await page.locator('#share-modal-list .pg-share-embed-toggle').first().click();
    const shareCode = await page.locator('#share-modal-list .pg-share-embed-code').first().inputValue();
    assert.ok(shareCode.includes(`/embed/s/${we.shareToken}`), `Expected share embed URL in ${shareCode}`);
    await page.keyboard.press('Escape');

    await page.goto(`${base}/embed/s/${we.shareToken}?theme=dark&layout=grid&cols=3&caption=1`);
    await settled(page, '.pg-embed-tile img');
    assert.equal(await page.locator('#top-bar').count(), 0, 'embed page must not render top-bar');
    assert.equal(await page.locator('#site-menu').count(), 0, 'embed page must not render sidebar');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    const html = await page.content();
    assert.ok(!html.includes('/original'), 'allow_download=0 embed must not expose /original');

    for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await assertNoOverflow(page, `embed-share-${vp.width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await record('Brand accent theme customizer (/manage/display) live update + reload persistence', async () => {
    await page.goto(`${base}/manage/display`);
    await settled(page, '#accent-theme-section');
    await checkResponsiveThemes(page, 'manage-display');

    await page.locator('button[data-accent-preset="terracotta"]').click();
    await page.locator('#site-display-form button[type="submit"]').click();
    await waitUntil(async () => {
      const val = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pg-accent').trim().toLowerCase());
      return val === '#b85a3a';
    }, 'live terracotta --pg-accent applied');

    await page.reload();
    await settled(page, '#accent-theme-section');
    assert.equal(await page.locator('html').getAttribute('data-accent'), 'terracotta');
    const persistedAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pg-accent').trim().toLowerCase());
    assert.equal(persistedAccent, '#b85a3a');

    // Restore default forest
    await page.locator('#display-accent-reset').click();
    await page.locator('#site-display-form button[type="submit"]').click();
    await waitUntil(async () => (await page.locator('html').getAttribute('data-accent')) === 'forest', 'restored forest accent');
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
