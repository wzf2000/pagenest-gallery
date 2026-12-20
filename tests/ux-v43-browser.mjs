#!/usr/bin/env node
// Wave M Playwright browser E2E verification:
// 1. Admin switches registration_mode to invite_only on /manage/settings and creates an invite on /manage/invites.
// 2. Fresh visitor context opens /signup, fills the copied invite code, and registers cleanly.
// 3. Using Chromium CDP WebAuthn virtual authenticator (CTAP2 internal residentKey + UV),
//    user binds a Passkey on /settings/security -> logs out -> signs back in passwordlessly on /login.
// 4. Owner creates a max_views=1 burn-after-read share -> visitor opens /s/:token once and sees the image ->
//    refreshes /s/:token and sees the limit-reached message (expected 410 ignored only for that reload).
// 5. Verifies light/dark themes and 1440 / 390 viewports with 0 pageErrors/consoleErrors/cspErrors/httpErrors.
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

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv43-'));
const runtimeDir = join(scratch, 'runtime');
let phpServer = null;
let browser = null;
let serverLog = '';
let currentStep = 'setup';
let allowBurnReload410 = false;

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
    if (allowBurnReload410 && /410|Failed to load resource/i.test(text)) return;
    if (/Content Security Policy|Refused to load|Refused to execute|Refused to apply|CSP/i.test(text)) cspErrors.push({ step: currentStep, message: text });
    else if (msg.type() === 'error') consoleErrors.push({ step: currentStep, message: text });
  });
  target.on('response', (res) => {
    const path = new URL(res.url()).pathname;
    if (allowBurnReload410 && res.status() === 410 && path.startsWith('/api/s/')) return;
    if (res.status() >= 400) httpErrors.push({ step: currentStep, status: res.status(), path });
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

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync(phpBin, ['-r', '$db = new PDO("sqlite:" . $argv[1] . "/gallery.sqlite"); $db->exec("UPDATE users SET role=\'admin\' WHERE username=\'ux12_viewer\'");', runtimeDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(await readFile(join(runtimeDir, 'fixture.json'), 'utf8'));

  const port = await freePort();
  const base = `http://localhost:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=20M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    { cwd: root, env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'split' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  phpServer.stdout.on('data', (c) => { serverLog += c; });
  phpServer.stderr.on('data', (c) => { serverLog += c; });
  await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const adminPage = await adminCtx.newPage();
  attachObservers(adminPage);

  let inviteCode = '';
  let burnUrl = '';

  await record('Admin switches to invite_only and generates invite code on /manage/invites', async () => {
    await login(adminPage, base, fixtureMeta.username, fixtureMeta.password);

    await adminPage.goto(`${base}/manage/settings`);
    await settled(adminPage, '#manage-registration-mode');
    await adminPage.locator('#manage-registration-mode').selectOption('invite_only');
    await adminPage.locator('#management-settings-form button[type="submit"]').click();
    await waitUntil(async () => {
      const r = await fetch(`${base}/api/site`);
      const d = await r.json();
      return d.site?.registration_mode === 'invite_only';
    }, 'registration_mode updated to invite_only');

    await adminPage.goto(`${base}/manage/invites`);
    await settled(adminPage, '#invite-create-form');
    await adminPage.locator('#invite-label').fill('Wave M E2E Invite');
    await adminPage.locator('#invite-max-uses').fill('1');
    await adminPage.locator('#invite-create-submit').click();
    await settled(adminPage, '#invite-created-banner:not([hidden]) #invite-created-code');
    inviteCode = (await adminPage.locator('#invite-created-code').innerText()).trim();
    assert.ok(inviteCode.startsWith('PN-') && inviteCode.length >= 24, `Unexpected invite code: ${inviteCode}`);
    await checkResponsiveThemes(adminPage, 'manage-invites');
  });

  await record('New visitor signs up using invite code on /signup', async () => {
    const invitedCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const invitedPage = await invitedCtx.newPage();
    attachObservers(invitedPage);

    await invitedPage.goto(`${base}/signup`);
    await settled(invitedPage, '#auth-invite_code');
    await checkResponsiveThemes(invitedPage, 'signup-invite-only');

    await invitedPage.locator('#auth-username').fill('invited_e2e');
    await invitedPage.locator('#auth-email').fill('invited_e2e@example.invalid');
    await invitedPage.locator('#auth-invite_code').fill(inviteCode);
    await invitedPage.locator('#auth-password').fill('WaveMPasskeySecret2026!');
    await invitedPage.locator('#auth-accept-terms').check();
    await invitedPage.locator('#auth-submit').click();
    await waitUntil(() => new URL(invitedPage.url()).pathname !== '/signup', 'invited signup redirect');
    await invitedCtx.close();
  });

  await record('Passkey register on /settings/security and passwordless login on /login via CDP virtual authenticator', async () => {
    const pkCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const pkPage = await pkCtx.newPage();
    attachObservers(pkPage);

    const cdp = await pkCtx.newCDPSession(pkPage);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      },
    });

    await login(pkPage, base, 'invited_e2e', 'WaveMPasskeySecret2026!');
    await pkPage.goto(`${base}/settings/security`);
    await settled(pkPage, '#passkeys-settings #passkey-add-btn');
    await pkPage.locator('#passkey-new-name').fill('CDP Virtual Key');
    await pkPage.locator('#passkey-add-btn').click();
    await settled(pkPage, '.pg-passkey-item');
    const pkText = await pkPage.locator('.pg-passkey-item').first().innerText();
    assert.ok(pkText.includes('CDP Virtual Key'), `Expected passkey item name, got: ${pkText}`);
    await checkResponsiveThemes(pkPage, 'settings-security-passkeys');

    // Sign out cleanly via API with session CSRF
    await pkPage.evaluate(async () => {
      const s = await (await fetch('/api/session')).json();
      await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': s.csrf }, body: '{}' });
    });

    await pkPage.goto(`${base}/login`);
    await settled(pkPage, '#auth-passkey');
    await checkResponsiveThemes(pkPage, 'login-with-passkey');
    await pkPage.locator('#auth-passkey').click();
    await waitUntil(() => new URL(pkPage.url()).pathname !== '/login', 'passkey passwordless login redirect');
    const me = await pkPage.evaluate(async () => (await (await fetch('/api/session')).json()).user);
    assert.equal(me?.username, 'invited_e2e', `Expected invited_e2e after passkey login, got ${JSON.stringify(me)}`);
    await pkCtx.close();
  });

  await record('Owner creates max_views=1 burn-after-read share; visitor opens once then refresh returns limit reached', async () => {
    const albumId = fixtureMeta.primary_album_id;
    await adminPage.goto(`${base}/album/${albumId}`);
    await settled(adminPage, '#album-share-links');
    await adminPage.locator('#album-share-links').click();
    await settled(adminPage, '#share-manager-dialog[open] #share-create-form');
    await adminPage.locator('#share-label').fill('Burn After Read E2E');
    await adminPage.locator('#share-max-views').fill('1');
    await adminPage.locator('#share-create-form button[type="submit"]').click();
    await adminPage.locator('#share-created-banner:not([hidden])').waitFor({ timeout: 10000 });
    burnUrl = await adminPage.locator('#share-created-banner input').inputValue();
    assert.ok(burnUrl.includes('/s/'), `Expected share URL, got: ${burnUrl}`);

    const visitorCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    const visitorPage = await visitorCtx.newPage();
    attachObservers(visitorPage);

    await visitorPage.goto(burnUrl);
    await settled(visitorPage, '#share-album-grid .pg-share-tile img');
    await waitUntil(async () => await visitorPage.evaluate(() => {
      const imgs = [...document.querySelectorAll('#share-album-grid img')];
      return imgs.length > 0 && imgs.some((img) => img.complete && img.naturalWidth > 0);
    }), 'burn-after-read first view image decoded');
    await checkResponsiveThemes(visitorPage, 'share-burn-first-view');

    allowBurnReload410 = true;
    await visitorPage.reload();
    await waitUntil(async () => {
      const text = await visitorPage.locator('#view').innerText();
      return /上限|失效|过期|limit|reached/i.test(text);
    }, 'burn-after-read 2nd view shows limit reached');
    allowBurnReload410 = false;
    await visitorCtx.close();
  });

  await adminCtx.close();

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
