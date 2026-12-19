#!/usr/bin/env node
// Phase 1 Playwright browser verification across /trash, /settings/storage, /manage/users, /manage/storage, and /manage/audit.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv3-phase1-'));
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

  // 1. Seed fixture using ux12-fixture.php then augment with trash items, duplicate copies & audit rows
  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const augmentPhp = `
    $db = new PDO('sqlite:' . $argv[1]);
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->prepare("UPDATE users SET role = 'admin', quota_bytes = 10485760 WHERE username = 'ux12_viewer'")->execute();
    $viewerId = $db->query("SELECT id FROM users WHERE username = 'ux12_viewer'")->fetchColumn();
    $imgs = $db->query("SELECT * FROM images WHERE user_id = " . $db->quote($viewerId) . " LIMIT 4")->fetchAll(PDO::FETCH_ASSOC);
    $now = gmdate('Y-m-d\\TH:i:s\\Z');
    $purge = gmdate('Y-m-d\\TH:i:s\\Z', time() + 28 * 86400);
    // Move 2 items to trash
    $db->prepare('UPDATE images SET deleted_at = ?, deleted_by = ?, purge_after = ? WHERE id = ?')->execute([$now, $viewerId, $purge, $imgs[0]['id']]);
    $db->prepare('UPDATE images SET deleted_at = ?, deleted_by = ?, purge_after = ? WHERE id = ?')->execute([$now, $viewerId, $purge, $imgs[1]['id']]);
    // Insert a duplicate copy with identical sha256 to imgs[2]
    $dupId = substr(hash('sha256', 'v3-browser-dup-1'), 0, 20);
    $db->prepare('INSERT INTO images(id,user_id,album_id,title,description,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at,moderation_status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
       ->execute([$dupId, $viewerId, $imgs[2]['album_id'], '重复测试图副本', '', 'dup-copy.png', $imgs[2]['mime'], $imgs[2]['extension'], $imgs[2]['width'], $imgs[2]['height'], $imgs[2]['size'], $imgs[2]['sha256'], 'public', $imgs[2]['original_path'], $imgs[2]['thumb_path'], $imgs[2]['medium_path'], $now, $now, 'approved']);
    // Seed an audit entry so table is populated right away
    $aid = substr(hash('sha256', 'v3-browser-audit-1'), 0, 20);
    $db->prepare('INSERT INTO audit_logs(id,actor_id,actor_label,action,target_type,target_id,ip,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
       ->execute([$aid, $viewerId, 'ux12_viewer', 'image.trash', 'image', $imgs[0]['id'], '127.0.0.1', json_encode(['count' => 2]), $now]);
    echo json_encode(['restoreId' => $imgs[0]['id'], 'purgeId' => $imgs[1]['id'], 'dupSha' => $imgs[2]['sha256']]);
  `;
  const meta = JSON.parse(execFileSync(phpBin, ['-r', augmentPhp, join(runtimeDir, 'gallery.sqlite')], { encoding: 'utf8' }));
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  attachObservers(page);

  await record('Login via Auth UI & verify sidebar Trash link', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill('ux12_viewer');
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'redirect after login');
    await settled(page, '#site-menu a[href="/trash"]');
    assert.equal(await page.locator('#site-menu a[href="/trash"]').count(), 1);
  });

  await record('Multi-viewport Light/Dark audit: /trash, /settings/storage, /manage/users, /manage/storage, /manage/audit', async () => {
    const routes = [
      ['/trash', '.pg-trash-card'],
      ['/settings/storage', '.pg-quota-meter'],
      ['/manage/users', '.pg-user-quota-cell'],
      ['/manage/storage', '#manage-storage-policy-form'],
      ['/manage/audit', '.pg-audit-table'],
    ];
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(vp);
        for (const [path, sel] of routes) {
          await page.goto(`${base}${path}`);
          await settled(page, sel);
          await assertNoOverflow(page, `${path}:${vp.width}:${theme}`);
        }
      }
    }
    await setTheme(page, 'light');
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await record('Interactive /trash restore & permanent delete modal confirmation', async () => {
    await page.goto(`${base}/trash`);
    await settled(page, '.pg-trash-card');
    assert.equal(await page.locator('.pg-trash-card').count(), 2);

    // Thumbnails stream with valid naturalWidth
    const thumbOk = await page.evaluate(() => [...document.querySelectorAll('.pg-trash-card img')].every((i) => i.complete && i.naturalWidth > 0));
    assert.equal(thumbOk, true, 'Trash thumbnails should load cleanly via /api/trash/:id/thumb');

    // Restore first item directly
    await page.locator(`.pg-trash-card[data-id="${meta.restoreId}"] button`, { hasText: '还原' }).click();
    await waitUntil(async () => (await page.locator(`.pg-trash-card[data-id="${meta.restoreId}"]`).count()) === 0, 'restored card removed');

    // Permanently delete second item via secondary confirmation modal
    await page.locator(`.pg-trash-card[data-id="${meta.purgeId}"] button`, { hasText: '彻底删除' }).click();
    await page.locator('#pg-confirm-dialog[open]').waitFor({ timeout: 8000 });
    await page.locator('#pg-confirm-submit').click();
    await page.locator('#pg-confirm-dialog').waitFor({ state: 'hidden', timeout: 8000 });
    await waitUntil(async () => (await page.locator('.pg-trash-card').count()) === 0, 'trash empty state rendered');
  });

  await record('Interactive /manage/users quota modal & /manage/storage duplicate safe merge', async () => {
    await page.goto(`${base}/manage/users`);
    await settled(page, '.pg-user-quota-cell');
    await page.locator('button[data-user-quota]').first().click();
    await page.locator('#manage-user-quota-dialog[open]').waitFor({ timeout: 8000 });
    const quotaCheck = page.locator('#manage-user-quota-dialog input[type="checkbox"]');
    if (!(await quotaCheck.isChecked())) await quotaCheck.check();
    await page.locator('#quota-modal-value').fill('16');
    await page.locator('#manage-user-quota-dialog button[type="submit"]').click();
    await page.locator('#manage-user-quota-dialog').waitFor({ state: 'hidden', timeout: 8000 });

    await page.goto(`${base}/manage/storage`);
    await settled(page, '.pg-dedupe-admin-group');
    const beforeGroups = await page.locator('.pg-dedupe-admin-group').count();
    await page.locator('.pg-dedupe-admin-group button', { hasText: '安全合并清理' }).first().click();
    await page.locator('#pg-confirm-dialog[open]').waitFor({ timeout: 8000 });
    await page.locator('#pg-confirm-submit').click();
    await page.locator('#pg-confirm-dialog').waitFor({ state: 'hidden', timeout: 8000 });
    await waitUntil(async () => (await page.locator('.pg-dedupe-admin-group').count()) === beforeGroups - 1, 'duplicate group resolved');
  });

  await record('Verify /manage/audit reflects recent UI operations cleanly', async () => {
    await page.goto(`${base}/manage/audit`);
    await settled(page, '.pg-audit-table');
    const text = await page.locator('.pg-audit-table').innerText();
    assert.match(text, /storage\.dedupe/);
    assert.match(text, /user\.quota_update/);
    assert.match(text, /image\.restore/);
    assert.match(text, /image\.purge/);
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
      menuVisible: Boolean(document.querySelector('#site-menu') && getComputedStyle(document.querySelector('#site-menu')).visibility !== 'hidden'),
      hrefs: [...document.querySelectorAll('#site-menu a')].map((a) => a.getAttribute('href')),
    }));
  } catch {}
  console.error(JSON.stringify({ ok: false, step: currentStep, message: error.message, domDebug, pageErrors, consoleErrors, cspErrors, httpErrors, serverLogTail: serverLog.slice(-2000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
