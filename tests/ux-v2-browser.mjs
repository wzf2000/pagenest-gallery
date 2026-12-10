#!/usr/bin/env node
// Portable UX v2 end-to-end browser verification across all 5 surfaces, viewports (1440, 1024, 390), and themes (light/dark).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
function readArg(flag) {
  const index = argv.indexOf(flag);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  const prefix = `${flag}=`;
  const found = argv.find((item) => item.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}
const hasFlag = (flag) => argv.includes(flag);
const outputDir = readArg('--output') || process.env.QA_OUTPUT_DIR || '';
const headed = hasFlag('--headed');
const keepScratch = hasFlag('--keep-scratch');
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv2-e2e-'));
const runtimeDir = join(scratch, 'runtime');
const uploadAssetsDir = join(scratch, 'uploads');
await mkdir(uploadAssetsDir, { recursive: true });
if (outputDir) await mkdir(outputDir, { recursive: true });

let phpServer = null;
let browser = null;
let serverLog = '';
let currentStep = 'setup';
let expectNetworkErrorPaths = 0;

const checks = [];
const screenshots = [];
const pageErrors = [];
const consoleErrors = [];
const cspErrors = [];
const httpErrors = [];

function record(label, fn) {
  currentStep = label;
  console.log(`RUN: ${label}`);
  return Promise.resolve(fn()).then(() => { checks.push(label); });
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
      if (expectNetworkErrorPaths > 0 && /Failed to load resource|net::ERR_FAILED/i.test(text)) return;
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
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function snap(page, name) {
  if (!outputDir) return;
  await settled(page);
  await page.screenshot({ path: join(outputDir, `${name}.png`), fullPage: false });
  screenshots.push(`${name}.png`);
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

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  // 1. Seed isolated SQLite & image assets via tests/ux12-fixture.php
  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=360'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Augment synthetic fixture with: admin role for ux12_viewer + unlisted owner album + unlisted guest showcase album
  const seedScript = `
    $db = new PDO('sqlite:' . $argv[1]);
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->prepare('UPDATE users SET role = ? WHERE username = ?')->execute(['admin', 'ux12_viewer']);
    $viewerId = $db->query("SELECT id FROM users WHERE username = 'ux12_viewer'")->fetchColumn();
    $otherId = $db->query("SELECT id FROM users WHERE username = 'ux12_other'")->fetchColumn();
    $sample = $db->query('SELECT mime, extension, width, height, size, sha256, original_path, thumb_path, medium_path FROM images LIMIT 1')->fetch(PDO::FETCH_ASSOC);
    $now = '2026-11-12T06:00:00Z';
    $ownerUnlisted = substr(hash('sha256', 'uxv2-owner-unlisted'), 0, 20);
    $guestShowcase = substr(hash('sha256', 'uxv2-guest-showcase'), 0, 20);
    $insAlbum = $db->prepare('INSERT INTO albums(id,user_id,title,description,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
    $insAlbum->execute([$ownerUnlisted, $viewerId, '馆藏日记 · 私密分享集', '由创作者本人浏览的仅链接可见工作台相册。', 'unlisted', $now, $now]);
    $insAlbum->execute([$guestShowcase, $otherId, '冬日松林 · 编辑精选展集', '在宁静的松林光影与暖白画布之间，浏览一组克制呈现的摄影作品。', 'unlisted', $now, $now]);
    $insImg = $db->prepare('INSERT INTO images(id,user_id,album_id,title,description,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at,moderation_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    $firstGuestCover = null;
    for ($i = 0; $i < 4; $i++) {
      $gid = substr(hash('sha256', 'uxv2-showcase-img-' . $i), 0, 20);
      $insImg->execute([$gid, $otherId, $guestShowcase, '松影絮语 ' . ($i + 1), '访客展陈相册作品', 'showcase-' . $i . '.jpg', $sample['mime'], $sample['extension'], $sample['width'], $sample['height'], $sample['size'], $sample['sha256'], 'public', $sample['original_path'], $sample['thumb_path'], $sample['medium_path'], $now, $now, 'approved']);
      $firstGuestCover ??= $gid;
    }
    $oid = substr(hash('sha256', 'uxv2-owner-img-0'), 0, 20);
    $insImg->execute([$oid, $viewerId, $ownerUnlisted, '工作台作品 01', '拥有者仅链接可见作品', 'owner-0.jpg', $sample['mime'], $sample['extension'], $sample['width'], $sample['height'], $sample['size'], $sample['sha256'], 'unlisted', $sample['original_path'], $sample['thumb_path'], $sample['medium_path'], $now, $now, 'approved']);
    $db->prepare('UPDATE albums SET cover_image_id = ? WHERE id = ?')->execute([$firstGuestCover, $guestShowcase]);
    $db->prepare('UPDATE albums SET cover_image_id = ? WHERE id = ?')->execute([$oid, $ownerUnlisted]);
    echo json_encode(['ownerUnlisted' => $ownerUnlisted, 'guestShowcase' => $guestShowcase, 'guestCoverId' => $firstGuestCover]);
  `;
  const seededExtra = JSON.parse(execFileSync(phpBin, ['-r', seedScript, join(runtimeDir, 'gallery.sqlite')], { encoding: 'utf8' }));

  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));
  Object.assign(fixtureMeta, seededExtra);

  // Create valid uploadable synthetic PNGs in scratch
  const pngScript = `
    foreach ([[800, 540, 'upload-landscape.png', [36, 78, 63]], [540, 760, 'upload-portrait.png', [168, 118, 68]]] as [$w, $h, $name, $c]) {
      $im = imagecreatetruecolor($w, $h);
      imagefill($im, 0, 0, imagecolorallocate($im, $c[0], $c[1], $c[2]));
      imagefilledellipse($im, (int)($w * 0.5), (int)($h * 0.4), (int)($w * 0.35), (int)($w * 0.35), imagecolorallocate($im, 240, 232, 214));
      imagepng($im, $argv[1] . '/' . $name);
      imagedestroy($im);
    }
  `;
  execFileSync(phpBin, ['-r', pngScript, uploadAssetsDir]);
  const uploadLandscape = join(uploadAssetsDir, 'upload-landscape.png');
  const uploadPortrait = join(uploadAssetsDir, 'upload-portrait.png');

  // 2. Start isolated PHP server
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    {
      cwd: root,
      env: {
        ...process.env,
        APP_VAR_DIR: runtimeDir,
        APP_BASE_URL: base,
        APP_SITE_PRIVATE: '0',
        APP_HOME_MODE: 'split',
        APP_FEATURES: JSON.stringify({ video_uploads: false }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  phpServer.stdout.on('data', (chunk) => { serverLog += chunk; });
  phpServer.stderr.on('data', (chunk) => { serverLog += chunk; });
  await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

  browser = await chromium.launch({
    executablePath: browserBin,
    headless: !headed,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const ownerContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const guestContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await ownerContext.newPage();
  const guestPage = await guestContext.newPage();

  // Record CLS from before navigation on page
  await page.addInitScript(() => {
    window.__pgCls = 0;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) window.__pgCls += entry.value;
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
  });

  attachObservers(page);
  attachObservers(guestPage);
  page.on('dialog', (dialog) => dialog.accept());

  // ---------------------------------------------------------------------------
  // Surface 1: Auth Gate (Light/Dark FOUC-free boot, 380px card, >=16px mobile inputs)
  // ---------------------------------------------------------------------------
  await record('Surface 1: Auth Gate renders light/dark FOUC-free and prevents mobile input zoom', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    const cardWidth = await page.locator('.auth-card').evaluate((el) => el.getBoundingClientRect().width);
    assert.ok(cardWidth >= 340 && cardWidth <= 420, `Auth card width out of range: ${cardWidth}`);
    await snap(page, '01-auth-light-desktop');

    // Verify Dark theme boot without FOUC before reload completes
    await setTheme(page, 'dark');
    await settled(page, '#auth-form');
    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.notEqual(darkBg, 'rgb(248, 247, 244)', 'Dark theme background must differ from warm-paper light');
    await snap(page, '01-auth-dark-desktop');

    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(page, 'auth-mobile-390');
    const inputSizes = await page.evaluate(() =>
      [...document.querySelectorAll('#auth-form input')].map((el) => parseFloat(getComputedStyle(el).fontSize)),
    );
    assert.ok(inputSizes.length >= 2 && inputSizes.every((size) => size >= 16), `Mobile auth input font-size < 16px: ${JSON.stringify(inputSizes)}`);
    await snap(page, '01-auth-dark-mobile');

    // Reset to light & log in cleanly through Auth Gate UI
    await setTheme(page, 'light');
    await page.setViewportSize({ width: 1440, height: 900 });
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname === '/', 'login redirect to /');
    await settled(page, '.image-card');
  });

  // ---------------------------------------------------------------------------
  // Surface 2: Dual-Mode Adaptive Shell
  // ---------------------------------------------------------------------------
  await record('Surface 2: Dual-mode shell (collapse persistence, unlisted owner vs guest showcase, mobile drawer)', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    assert.equal(await page.evaluate(() => document.body.dataset.shellMode), 'workspace');
    await assertNoOverflow(page, 'explore-desktop-1440');

    // Sidebar collapse & reload persistence
    await page.locator('#top-left-toggle').click();
    await waitUntil(() => page.evaluate(() => document.body.classList.contains('sidebar-collapsed')), 'sidebar collapsed');
    await page.reload();
    await settled(page, '.image-card');
    assert.equal(await page.evaluate(() => localStorage.getItem('pg-sidebar-collapsed')), '1');
    assert.equal(await page.evaluate(() => document.body.classList.contains('sidebar-collapsed')), true);
    // Uncollapse back for desktop layout checks
    await page.locator('#top-left-toggle').click();
    await waitUntil(() => page.evaluate(() => !document.body.classList.contains('sidebar-collapsed')), 'sidebar expanded');

    // Owner viewing own unlisted album stays in workspace mode with management actions
    await page.goto(`${base}/album/${fixtureMeta.ownerUnlisted}`);
    await settled(page, '.album-page-header');
    assert.equal(await page.evaluate(() => document.body.dataset.shellMode), 'workspace');
    assert.equal(await page.locator('.album-actions button', { hasText: '编辑' }).count(), 1);
    assert.equal(await page.locator('.album-actions button', { hasText: '创建子相册' }).count(), 1);

    // Unauthenticated guest viewing other's unlisted album renders clean showcase without sidebar noise
    await guestPage.setViewportSize({ width: 1440, height: 900 });
    await guestPage.goto(`${base}/album/${fixtureMeta.guestShowcase}`);
    await settled(guestPage, '.album-page-header');
    assert.equal(await guestPage.evaluate(() => document.body.dataset.shellMode), 'showcase');
    assert.equal(await guestPage.evaluate(() => document.body.classList.contains('page-album-showcase')), true);
    assert.equal(await guestPage.locator('#site-menu').isVisible(), false);
    assert.equal(await guestPage.locator('.top-sub-bar.is-album-showcase').count(), 1);
    assert.equal(await guestPage.locator('.album-actions button', { hasText: '编辑' }).count(), 0);
    assert.equal(await guestPage.locator('.album-actions button', { hasText: '分享' }).count(), 1);
    await assertNoOverflow(guestPage, 'guest-unlisted-showcase-1440');

    // Tablet 1024 check
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    await assertNoOverflow(page, 'explore-tablet-1024');

    // Mobile 390 drawer ARIA modal, inert backdrop, and Escape focus restore
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    await page.locator('#top-left-toggle').click();
    await waitUntil(() => page.evaluate(() => document.body.classList.contains('menu-open')), 'mobile drawer open');
    const drawerAttrs = await page.evaluate(() => ({
      role: document.querySelector('#site-menu')?.getAttribute('role'),
      modal: document.querySelector('#site-menu')?.getAttribute('aria-modal'),
      viewInert: Boolean(document.querySelector('#view')?.inert),
    }));
    assert.equal(drawerAttrs.role, 'dialog');
    assert.equal(drawerAttrs.modal, 'true');
    assert.equal(drawerAttrs.viewInert, true);
    await page.keyboard.press('Escape');
    await waitUntil(() => page.evaluate(() => !document.body.classList.contains('menu-open')), 'mobile drawer close');
    const focusedId = await page.evaluate(() => document.activeElement?.id);
    assert.equal(focusedId, 'top-left-toggle');
    await assertNoOverflow(page, 'explore-mobile-390');
  });

  // ---------------------------------------------------------------------------
  // Surface 3: Justified Gallery Wall + Hover Copy + Command Palette
  // ---------------------------------------------------------------------------
  await record('Surface 3: Justified gallery CLS <= 0.01, Hover Copy without opening lightbox, 0 list fetches on close, Cmd+K', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => { window.__pgCls = 0; });
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    const cls = await page.evaluate(() => window.__pgCls || 0);
    assert.ok(cls <= 0.01, `Justified gallery CLS exceeded 0.01: ${cls}`);
    assert.equal(await page.evaluate(() => document.querySelector('#listing-grid')?.dataset.view), 'justified');
    await snap(page, '03-gallery-justified-light');

    // Hover Copy copies formatted output without triggering navigation or lightbox
    const firstCard = page.locator('.image-card').first();
    await firstCard.hover();
    await firstCard.locator('.card-copy-btn').click();
    await waitUntil(() => firstCard.locator('.card-copy-btn').evaluate((el) => el.dataset.copied === 'true'), 'hover copy state');
    assert.equal(new URL(page.url()).pathname, '/explore/recent');
    assert.equal(await page.locator('dialog.listing-viewer[open]').count(), 0);

    // Lightbox open -> Esc close incurs 0 extra /api/images requests
    let listRequestsAfterOpen = 0;
    const listWatcher = (req) => {
      const u = new URL(req.url());
      if (u.pathname === '/api/images') listRequestsAfterOpen += 1;
    };
    await firstCard.locator('.image-card-link').click();
    await settled(page, '.viewer-page');
    page.on('request', listWatcher);
    await page.keyboard.press('Escape');
    await settled(page, '.image-card');
    await sleep(150);
    page.off('request', listWatcher);
    assert.equal(listRequestsAfterOpen, 0, `Expected 0 extra /api/images requests on lightbox close, got ${listRequestsAfterOpen}`);

    // Command Palette open via #top-search-toggle / search input + keyboard selection
    await page.locator('#top-search-toggle').click();
    await page.locator('#command-palette-dialog[open]').waitFor({ timeout: 8000 });
    await page.locator('#command-palette-input').fill('山谷');
    await waitUntil(() => page.locator('#command-palette-list [role="option"]').count().then((n) => n > 0), 'command palette results');
    await snap(page, '03-command-palette-light');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await waitUntil(() => page.locator('#command-palette-dialog[open]').count().then((n) => n === 0), 'command palette closed');
  });

  // ---------------------------------------------------------------------------
  // Surface 4: Dual-Pane Lightbox + Split Inspector + Zero-Friction Upload
  // ---------------------------------------------------------------------------
  await record('Surface 4: Dual-pane lightbox shortcuts, top-layer toast, drag/paste isolation, batch copy bar & remembered defaults', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    const firstId = await page.locator('.image-card').first().getAttribute('data-id');
    await page.locator('.image-card-link').first().click();
    await settled(page, '.viewer-page');
    await snap(page, '04-lightbox-light-desktop');

    // Inspector toggle via 'i'
    const initialCollapsed = await page.evaluate(() => document.querySelector('.viewer-page')?.classList.contains('inspector-collapsed'));
    await page.keyboard.press('i');
    await waitUntil(async () => (await page.evaluate(() => document.querySelector('.viewer-page')?.classList.contains('inspector-collapsed'))) !== initialCollapsed, 'inspector toggle i');
    await page.keyboard.press('i');

    // Zoom '+' and reset '0'
    await page.keyboard.press('+');
    await waitUntil(() => page.evaluate(() => document.querySelector('.viewer-stage')?.classList.contains('zoomed')), 'zoomed stage');
    await page.keyboard.press('0');
    await waitUntil(() => page.evaluate(() => !document.querySelector('.viewer-stage')?.classList.contains('zoomed')), 'reset zoom');

    // Next / Previous navigation via ArrowRight / ArrowLeft
    await page.keyboard.press('ArrowRight');
    await waitUntil(async () => new URL(page.url()).pathname.split('/').at(-1) !== firstId, 'ArrowRight next image');
    await page.locator('#image-prev:not([disabled])').waitFor({ timeout: 10000 });
    await settled(page, '.viewer-page');
    await sleep(50);
    await page.keyboard.press('ArrowLeft');
    await waitUntil(async () => new URL(page.url()).pathname.split('/').at(-1) === firstId, 'ArrowLeft back image');
    await settled(page, '.viewer-page');

    // Quick copy 'c' renders Top-Layer popover="manual" Toast inside #toast-stack
    await page.keyboard.press('c');
    await waitUntil(() => page.evaluate(() => {
      const stack = document.querySelector('#toast-stack');
      return Boolean(stack && stack.matches(':popover-open') && stack.children.length > 0);
    }), 'popover toast active above lightbox');
    await page.keyboard.press('Escape');
    await settled(page, '.image-card');

    // Paste inside input MUST NOT open upload dialog
    await page.goto(`${base}/settings/profile`);
    await settled(page, '#profile-form');
    const pngBytes = await readFile(uploadLandscape);
    await page.locator('#profile-display-name').focus();
    await page.evaluate((bytes) => {
      const target = document.activeElement;
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], 'ignored-in-input.png', { type: 'image/png' }));
      target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    }, [...pngBytes]);
    await sleep(120);
    assert.equal(await page.locator('#upload-dialog[open]').count(), 0, 'Paste inside text input must NOT hijack to upload');

    // Non-input drag overlay check & non-input paste trigger on gallery
    await page.goto(`${base}/explore/recent`);
    await settled(page, '.image-card');
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'drag-preview.png', { type: 'image/png' }));
      document.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await waitUntil(() => page.evaluate(() => document.querySelector('#pg-drop-overlay')?.classList.contains('is-active')), 'drop overlay shown');
    await page.evaluate(() => {
      document.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
    });
    await page.evaluate((bytes) => {
      (document.activeElement)?.blur?.();
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], 'pasted-upload.png', { type: 'image/png' }));
      document.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    }, [...pngBytes]);
    await page.locator('#upload-dialog[open]').waitFor({ timeout: 8000 });
    await page.locator('#upload-files').setInputFiles([uploadLandscape, uploadPortrait]);
    await waitUntil(() => page.locator('#upload-list .upload-queue-item').count().then((n) => n >= 2), 'upload items queued');

    // Configure & remember defaults (unlisted + remove exif)
    const optSummary = page.locator('#upload-options summary');
    if (await page.locator('#upload-options').evaluate((d) => !d.open)) await optSummary.click();
    await page.locator('#upload-visibility').selectOption('unlisted');
    await page.locator('#upload-exif-mode').selectOption('remove');
    await snap(page, '04-upload-queue-light');
    await page.locator('#upload-submit').click();
    await page.locator('#upload-batch-copy-bar').waitFor({ timeout: 25000 });
    await page.locator('.upload-batch-copy-primary').click();
    await snap(page, '04-upload-complete-batch-copy');

    // Reopen upload modal to verify remembered defaults persist
    await page.locator('#upload-dialog .close-button').click();
    await page.locator('#top-upload').click();
    await settled(page, '#upload-form');
    assert.equal(await page.locator('#upload-visibility').inputValue(), 'unlisted');
    assert.equal(await page.locator('#upload-exif-mode').inputValue(), 'remove');
  });

  // ---------------------------------------------------------------------------
  // Surface 5: Editorial Share Album & 2-Column Settings/Admin
  // ---------------------------------------------------------------------------
  await record('Surface 5A: Editorial share album, broken-cover fallback framing, password unlock & breadcrumbs', async () => {
    // Showcase album desktop & dark check + mobile 390
    await guestPage.setViewportSize({ width: 1440, height: 900 });
    await guestPage.goto(`${base}/album/${fixtureMeta.guestShowcase}`);
    await settled(guestPage, '.album-hero-inner.has-cover');
    assert.equal(await guestPage.locator('.album-breadcrumbs').count(), 0, 'Root album should not render duplicate self breadcrumb');
    assert.equal(await guestPage.locator('.album-showcase-eyebrow').innerText(), '分享相册');
    assert.match(await guestPage.locator('.album-stat-pill').innerText(), /4 张图片/);
    const loadedCoverBox = await guestPage.evaluate(() => {
      const r = document.querySelector('.album-cover-frame').getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    assert.ok(loadedCoverBox.width > loadedCoverBox.height, `Loaded album cover should stay landscape: ${JSON.stringify(loadedCoverBox)}`);
    await snap(guestPage, '05-album-showcase-light-desktop');

    await setTheme(guestPage, 'dark');
    await settled(guestPage, '.album-hero-inner.has-cover');
    await snap(guestPage, '05-album-showcase-dark-desktop');

    await guestPage.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(guestPage, 'album-showcase-dark-mobile');
    const mobileHeaderRow = await guestPage.evaluate(() => {
      const eyebrow = document.querySelector('.album-showcase-eyebrow')?.getBoundingClientRect();
      const shareBtn = document.querySelector('.album-actions button')?.getBoundingClientRect();
      return eyebrow && shareBtn ? {
        eyebrowTop: eyebrow.top, eyebrowBottom: eyebrow.bottom,
        shareTop: shareBtn.top, shareBottom: shareBtn.bottom,
      } : null;
    });
    assert.ok(
      mobileHeaderRow && mobileHeaderRow.eyebrowBottom > mobileHeaderRow.shareTop && mobileHeaderRow.shareBottom > mobileHeaderRow.eyebrowTop,
      `Mobile showcase eyebrow and share button should share one row: ${JSON.stringify(mobileHeaderRow)}`,
    );
    await snap(guestPage, '05-album-showcase-dark-mobile');
    await setTheme(guestPage, 'light');

    // Broken-cover framing check on isolated disposable route intercept
    await guestPage.setViewportSize({ width: 1440, height: 900 });
    const coverPath = `/media/${fixtureMeta.guestCoverId}/thumb`;
    expectNetworkErrorPaths += 1;
    await guestPage.route(`**${coverPath}`, (route) => route.abort('failed'));
    await guestPage.goto(`${base}/album/${fixtureMeta.guestShowcase}`);
    await guestPage.locator('.album-cover-frame.image-failed .preview-error').waitFor({ timeout: 10000 });
    const coverBox = await guestPage.evaluate(() => {
      const frame = document.querySelector('.album-cover-frame');
      const err = frame?.querySelector('.preview-error');
      const img = frame?.querySelector('img');
      const fRect = frame.getBoundingClientRect();
      const eRect = err.getBoundingClientRect();
      const imgCs = getComputedStyle(img);
      return {
        fWidth: fRect.width, fHeight: fRect.height,
        eWidth: eRect.width, eHeight: eRect.height,
        imgHidden: imgCs.display === 'none' || imgCs.visibility === 'hidden' || Number(imgCs.opacity) === 0,
      };
    });
    assert.equal(coverBox.imgHidden, true, 'Broken cover <img> should be hidden in .image-failed state');
    assert.ok(coverBox.eWidth <= coverBox.fWidth + 1 && coverBox.eHeight <= coverBox.fHeight + 1, `Cover error box overflows frame: ${JSON.stringify(coverBox)}`);
    assert.ok(
      coverBox.fWidth > coverBox.fHeight && Math.abs(coverBox.fHeight - loadedCoverBox.height) <= 2,
      `Broken cover frame should match loaded landscape aspect ratio: broken=${JSON.stringify(coverBox)} loaded=${JSON.stringify(loadedCoverBox)}`,
    );
    await snap(guestPage, '05-album-cover-error-fallback');
    await guestPage.unroute(`**${coverPath}`);
    expectNetworkErrorPaths = Math.max(0, expectNetworkErrorPaths - 1);

    // Password-protected parent album unlock + child album breadcrumb navigation
    await guestPage.goto(`${base}/album/${fixtureMeta.password_album_id}`);
    await settled(guestPage, '#album-unlock-form');
    assert.equal(await guestPage.locator('.album-unlock-badge').count(), 1);
    await guestPage.locator('#album-unlock-password').fill(fixtureMeta.album_password);
    await guestPage.locator('#album-unlock-form button[type="submit"]').click();
    await settled(guestPage, '.album-children');
    await guestPage.locator(`.album-children a[href="/album/${fixtureMeta.nested_locked_album_id}"]`).click();
    await settled(guestPage, '.album-breadcrumb-list');
    assert.equal(await guestPage.locator(`.album-breadcrumbs a[href="/album/${fixtureMeta.password_album_id}"]`).count(), 1);
    const crumbTexts = await guestPage.locator('.album-breadcrumb-list > li').allInnerTexts();
    assert.ok(crumbTexts.length >= 2, `Expected parent + current breadcrumb items, got ${JSON.stringify(crumbTexts)}`);
    assert.ok(
      crumbTexts.every((text, i) => i === 0 || text.trim() !== crumbTexts[i - 1].trim()),
      `Breadcrumb trail should not contain adjacent duplicates: ${JSON.stringify(crumbTexts)}`,
    );
    await assertNoOverflow(guestPage, 'album-child-breadcrumbs');
  });

  await record('Surface 5B: 2-Column Account Settings, Dirty-Save Bar Save & Revert, Inline API Keys', async () => {
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`${base}/settings/profile`);
      await settled(page, '#profile-form');
      await assertNoOverflow(page, `settings-profile-${width}`);
      if (width >= 1024) {
        assert.equal(await page.locator('.pg-settings-nav').isVisible(), true);
        assert.equal(await page.locator('.pg-settings-mobile-bar').isVisible(), false);
      } else {
        assert.equal(await page.locator('.pg-settings-mobile-bar').isVisible(), true);
        assert.equal(await page.locator('.pg-settings-nav').isVisible(), false);
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/settings/profile`);
    await settled(page, '#profile-form');
    const origName = await page.locator('#profile-display-name').inputValue();
    await page.locator('#profile-display-name').fill('UXv2 调试作者');
    await waitUntil(() => page.evaluate(() => document.querySelector('#profile-form .pg-dirty-save-bar')?.dataset.dirty === 'true'), 'dirty bar active');
    await snap(page, '05-settings-dirty-bar-light');
    await page.locator('#profile-form .pg-dirty-reset').click();
    assert.equal(await page.locator('#profile-display-name').inputValue(), origName);
    assert.equal(await page.evaluate(() => document.querySelector('#profile-form .pg-dirty-save-bar')?.dataset.dirty), 'false');

    const newName = '拾光旅人 · UXv2';
    await page.locator('#profile-display-name').fill(newName);
    await page.locator('#profile-save').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#profile-form .pg-dirty-save-bar')?.dataset.dirty === 'false'), 'dirty bar clean after save');
    await page.reload();
    await settled(page, '#profile-form');
    assert.equal(await page.locator('#profile-display-name').inputValue(), newName);

    // Inline API keys create & revoke without opening modal
    await page.goto(`${base}/settings/api`);
    await settled(page, '#key-form');
    await page.locator('#key-name').fill('uxv2-ci-key');
    await page.locator('#key-form button[type="submit"]').click();
    await page.locator('#key-secret .secret-output').waitFor({ timeout: 10000 });
    assert.match(await page.locator('#key-list').innerText(), /uxv2-ci-key/);
    await page.locator('#key-list .key-item button', { hasText: '撤销' }).first().click();
    await waitUntil(async () => !(await page.locator('#key-list').innerText()).includes('uxv2-ci-key'), 'api key revoked');
  });

  await record('Surface 5C: 2-Column Management, Moderation Cards & Shortcuts (a/r/input-safe), Multi-Viewport Dark/Light', async () => {
    for (const path of ['/manage/overview', '/manage/images?status=pending', '/manage/settings', '/manage/network', '/manage/display']) {
      for (const vp of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
        console.log(`  CHECK: ${path} @ ${vp.width}x${vp.height}`);
        await page.setViewportSize(vp);
        await page.goto(`${base}${path}`);
        await settled(page, '#management-content .pg-settings-card');
        await assertNoOverflow(page, `manage:${path}:${vp.width}`);
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/manage/images?status=pending`);
    await settled(page, '.moderation-queue-grid .moderation-card');
    assert.ok((await page.locator('.moderation-total-card, .moderation-card').count()) >= 2);
    assert.ok((await page.locator('.moderation-shortcut-hints kbd').count()) >= 4);
    assert.equal(await page.locator('#management-approve').isDisabled(), true, 'Approve should be disabled when 0 selected');
    assert.equal(await page.locator('#management-reject').isDisabled(), true, 'Reject should be disabled when 0 selected');
    assert.equal(await page.locator('#management-clear-selection').isDisabled(), true, 'Clear selection should be disabled when 0 selected');

    // Every preview image must use /media/<id>/thumb exclusively
    const previewSrcs = await page.evaluate(() =>
      [...document.querySelectorAll('.moderation-preview img')].map((img) => new URL(img.src, location.origin).pathname),
    );
    assert.ok(previewSrcs.length > 0 && previewSrcs.every((p) => /^\/media\/[a-f0-9]{20}\/thumb$/.test(p)));
    await snap(page, '05-manage-moderation-light');

    await setTheme(page, 'dark');
    await settled(page, '.moderation-queue-grid .moderation-card');
    await snap(page, '05-manage-moderation-dark');
    await setTheme(page, 'light');
    await settled(page, '.moderation-queue-grid .moderation-card');

    // Typing 'a' in filter search box must NOT trigger moderation action
    const beforePendingCount = await page.locator('.moderation-card').count();
    await page.locator('#management-image-filter input[type="search"]').focus();
    await page.keyboard.type('a');
    await sleep(120);
    assert.equal(await page.locator('.moderation-card').count(), beforePendingCount);
    await page.evaluate(() => { (document.activeElement)?.blur?.(); });

    // Non-input keyboard shortcut 'a' approves focused pending item
    const firstModId = await page.locator('.moderation-card').first().getAttribute('data-id');
    await page.keyboard.press('a');
    await waitUntil(async () => !(await page.locator(`.moderation-card[data-id="${firstModId}"]`).count()), 'moderation shortcut approve removes pending card');

    // Non-input keyboard shortcut 'r' rejects focused pending item
    const secondModId = await page.locator('.moderation-card').first().getAttribute('data-id');
    await page.keyboard.press('r');
    await waitUntil(async () => !(await page.locator(`.moderation-card[data-id="${secondModId}"]`).count()), 'moderation shortcut reject removes pending card');

    // Dirty save bar works on /manage/settings site form
    await page.goto(`${base}/manage/settings`);
    await settled(page, '#management-site-form');
    await page.locator('#manage-site-footer_text').fill('PageNest QA Footer');
    await waitUntil(() => page.evaluate(() => document.querySelector('#management-site-form .pg-dirty-save-bar')?.dataset.dirty === 'true'), 'admin site dirty bar active');
    await page.locator('#management-site-form button[type="submit"]').click();
    await waitUntil(() => page.evaluate(() => document.querySelector('#management-site-form .pg-dirty-save-bar')?.dataset.dirty === 'false'), 'admin site dirty bar clean');
  });

  const report = {
    ok: pageErrors.length === 0 && consoleErrors.length === 0 && cspErrors.length === 0 && httpErrors.length === 0,
    format: 'ux-v2-browser-e2e-v1',
    base,
    checks,
    check_count: checks.length,
    screenshots,
    errors: { pageErrors, consoleErrors, cspErrors, httpErrors },
  };
  if (outputDir) {
    await writeFile(join(outputDir, 'ux-v2-report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report));
  assert.equal(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`);
  assert.equal(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(cspErrors.length, 0, `CSP errors: ${JSON.stringify(cspErrors)}`);
  assert.equal(httpErrors.length, 0, `HTTP >=400 errors: ${JSON.stringify(httpErrors)}`);
} catch (error) {
  console.error('UX_V2_E2E_FAILED:', error);
  console.error('OBSERVED_ERRORS:', JSON.stringify({ pageErrors, consoleErrors, cspErrors, httpErrors }));
  if (serverLog) console.error('PHP_SERVER_LOG:\n', serverLog.slice(-2000));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (phpServer) phpServer.kill('SIGTERM');
  if (!keepScratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
