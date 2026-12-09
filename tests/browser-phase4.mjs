#!/usr/bin/env node
// Focused daily workflows for the independent prototype; synthetic local data only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase4/browser');
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const browserBin = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-phase4-browser-'));
await mkdir(output, { recursive: true });
const checks = [], errors = [], security = [], httpErrors = [], measurements = [];
let browser, server, page, base, csrf, active = 'setup', serverLog = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 12000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { if (await fn()) return; } catch (error) { last = error; } await pause(60); }
  throw new Error('Timeout: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function record(label, fn) { active = label; await fn(); checks.push(label); }
async function api(path, options = {}) {
  const response = await page.request.fetch(base + path, options);
  assert.ok(response.ok(), `${options.method || 'GET'} ${path}: ${response.status()} ${await response.text()}`);
  return response.json();
}
async function screenshot(name) {
  await page.evaluate(async () => {
    await Promise.all([...document.images].filter((image) => { const rect = image.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight; }).map((image) => image.decode().catch(() => {})));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path: join(output, name), fullPage: false });
}
async function loaded(selector) {
  await page.locator(selector).first().waitFor();
  await page.waitForFunction(() => [...document.images].filter((image) => { const rect = image.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight; }).every((image) => image.complete && image.naturalWidth > 0));
}
async function goto(path, selector) { await page.goto(base + path); if (selector) await loaded(selector); }
async function noOverflow(label) {
  const box = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, header: document.querySelector('#top-bar').getBoundingClientRect().height, sidebars: document.querySelectorAll('.sidebar,#app-sidebar').length }));
  assert.ok(box.scroll <= box.width, `${label}: horizontal overflow ${JSON.stringify(box)}`);
  assert.ok(Math.abs(box.header - 50) <= 1, `${label}: shared 50px horizontal navigation`);
  assert.equal(box.sidebars, 0, `${label}: no global sidebar`); measurements.push({ label, ...box });
}

try {
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core');
  const listener = createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port; await new Promise((resolve) => listener.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...process.env, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: base, APP_SITE_PRIVATE: '1', APP_HOME_MODE: 'landing', APP_FEATURES: '{}' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (value) => { serverLog += value; }); server.stderr.on('data', (value) => { serverLog += value; });
  await until(async () => (await fetch(base + '/api/health')).ok, 'PHP readiness');
  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, permissions: ['clipboard-read', 'clipboard-write'] });
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push({ during: active, message: error.message }));
  page.on('console', (message) => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) security.push({ during: active, message: message.text() }); else if (message.type() === 'error') errors.push({ during: active, message: message.text() }); });
  page.on('response', (response) => { if (response.status() >= 400) httpErrors.push({ during: active, status: response.status(), path: new URL(response.url()).pathname }); });

  await record('mobile anonymous entry preserves the centered 310px login card', async () => {
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/', '.auth-card');
    assert.equal(new URL(page.url()).pathname, '/login');
    const rect = await page.locator('.auth-card').boundingBox();
    assert.ok(Math.abs(rect.width - 310) <= 2); assert.ok(Math.abs(rect.x + rect.width / 2 - 195) <= 2); assert.ok(Math.abs(rect.y + rect.height / 2 - 422) <= 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await screenshot('login-mobile.png'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  const username = 'phase4_browser', password = 'Phase-four-password-2026', updatedPassword = 'Phase-four-updated-password-2026';
  await record('signup and profile editing update the personal header without changing account identifiers', async () => {
    await goto('/signup', '.auth-card');
    await page.locator('#auth-username').fill(username); await page.locator('#auth-email').fill('phase4-browser@example.invalid'); await page.locator('#auth-password').fill(password);
    await page.locator('#auth-accept-terms').check(); await page.locator('#auth-submit').click();
    await until(() => new URL(page.url()).pathname === '/', 'signup returns home'); await loaded('.home-hero');
    csrf = (await api('/api/session')).csrf;
    await goto('/settings/profile', '#profile-form');
    await page.locator('#profile-form [name="display_name"]').fill('拾光旅人');
    await page.locator('#profile-form [name="bio"]').fill('记录微小的日常，也收藏远行的风景。\n这是隔离环境里的合成测试账户。');
    await page.locator('#profile-form [name="website"]').fill('https://example.invalid/travel');
    await page.locator('#profile-form button[type="submit"]').click();
    await until(async () => (await api('/api/account/profile')).profile.display_name === '拾光旅人', 'profile saved');
    await noOverflow('desktop profile settings'); await screenshot('settings-profile-desktop.png');
    await goto('/user/' + username, '#profile-header');
    assert.match(await page.locator('#profile-header').innerText(), /拾光旅人/);
    assert.match(await page.locator('#profile-header').innerText(), /记录微小的日常/);
    assert.equal(await page.locator('#profile-header a[href="https://example.invalid/travel"]').getAttribute('rel').then((value) => value.includes('noopener')), true);
    const profile = (await api('/api/account/profile')).profile;
    assert.equal(profile.username, username); assert.equal(profile.email, 'phase4-browser@example.invalid');
    await noOverflow('desktop empty personal profile');
  });

  // Local GD-generated fixtures contain no production user content.
  execFileSync('php', ['-r', '$sizes=[[1280,850],[850,1150],[1200,900],[1280,720],[960,1200]];foreach($sizes as $i=>$s){[$w,$h]=$s;$im=imagecreatetruecolor($w,$h);for($y=0;$y<$h;$y++){$c=imagecolorallocate($im,145+$i*9-(int)($y/$h*30),185-$i*5,205-$i*8);imageline($im,0,$y,$w,$y,$c);}imagefilledellipse($im,(int)($w*.72),(int)($h*.25),(int)($w*.17),(int)($w*.17),imagecolorallocate($im,245,221,175));imagefilledpolygon($im,[0,$h,(int)($w*.32),(int)($h*.38),(int)($w*.8),$h],imagecolorallocate($im,55+$i*5,101,109));imagefilledpolygon($im,[(int)($w*.35),$h,(int)($w*.78),(int)($h*.5),$w,$h],imagecolorallocate($im,43,79+$i*5,87));imagestring($im,3,20,$h-30,"SYNTHETIC QA",imagecolorallocate($im,235,240,230));imagepng($im,$argv[1]."/scene-".$i.".png");imagedestroy($im);}', scratch]);
  const seeded = [];
  for (let index = 0; index < 5; index++) {
    const result = await api('/api/images', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, multipart: { source: { name: `scene-${index}.png`, mimeType: 'image/png', buffer: await readFile(join(scratch, `scene-${index}.png`)) }, title: ['海岸晨光', '山间来信', '静谧午后', '云的方向', '落日之后'][index] } }); seeded.push(result.items[0]);
  }

  let organizedAlbum;
  await record('upload results create an album from that batch and preserve direct/embed links', async () => {
    await goto('/upload', '#upload-dialog[open]');
    await page.locator('#upload-files').setInputFiles(join(scratch, 'scene-0.png')); await page.locator('.upload-file-preview').waitFor();
    await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
    await page.locator('#upload-code-format').selectOption('markdown'); assert.match(await page.locator('#upload-code-output').inputValue(), /^!\[/);
    await screenshot('upload-results-desktop.png');
    await page.locator('#upload-create-album').click(); await page.locator('#album-form').waitFor();
    await page.locator('#album-title').fill('风景札记'); await page.locator('#album-description').fill('从上传结果整理到相册的合成照片');
    await page.locator('#album-form button[type="submit"]').click();
    await until(() => new URL(page.url()).pathname.startsWith('/album/'), 'created album route'); await loaded('.album-page-header'); await loaded('.image-card');
    assert.equal(await page.locator('.image-card').count(), 1, 'only this upload batch is collected');
    const albumId = new URL(page.url()).pathname.split('/').pop(); organizedAlbum = (await api('/api/albums/' + albumId)).album;
    assert.equal(organizedAlbum.image_count, 1); assert.equal(await page.locator('#upload-dialog').evaluate((dialog) => dialog.open), false);
  });

  await record('a later upload moves to the selected existing album and personal tabs reach the owner', async () => {
    await goto('/upload', '#upload-dialog[open]');
    await page.locator('#upload-files').setInputFiles([join(scratch, 'scene-1.png'), join(scratch, 'scene-2.png')]); await page.locator('.upload-file-preview').first().waitFor();
    await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
    await page.locator('#upload-move-album').click(); await page.locator('#bulk-action-form').waitFor();
    await page.locator('#bulk-target-album').selectOption(organizedAlbum.id); await page.locator('#bulk-confirm').click();
    await until(async () => (await api('/api/albums/' + organizedAlbum.id)).album.image_count === 3, 'new batch moved');
    await goto('/mine', '#profile-header'); await loaded('.image-card');
    assert.equal(new URL(page.url()).pathname, '/user/' + username); assert.equal(await page.locator('.image-card').count(), 8);
    await noOverflow('desktop personal wall'); await screenshot('profile-desktop.png');
    await page.locator(`a[href="/user/${username}/albums"]`).filter({ hasText: '相册' }).first().click(); await loaded('.album-card');
    assert.equal(await page.locator('.album-card').count(), 1); await screenshot('profile-albums-desktop.png');
    await goto('/image/' + seeded[0].id, '.viewer-page');
    await page.locator(`.viewer-owner a[href="/user/${username}"]`).click(); await loaded('#profile-header');
    assert.equal(new URL(page.url()).pathname, '/user/' + username);
  });

  await record('password change keeps this browser signed in and mobile profile/settings fit the viewport', async () => {
    await goto('/settings/password', '#password-form');
    await page.locator('#password-form [name="current_password"]').fill(password);
    await page.locator('#password-form [name="password"]').fill(updatedPassword);
    await page.locator('#password-form [name="password_confirm"]').fill(updatedPassword);
    await page.locator('#password-form button[type="submit"]').click();
    // Wait for the completed browser request before reading the rotated cookie.
    // Polling with an old session cookie during session_regenerate_id can create
    // an unrelated anonymous session and overwrite the test context's cookie.
    await page.locator('#password-success').waitFor({ state: 'visible' });
    const changedSession = await api('/api/session');
    assert.equal(changedSession.user?.username, username); assert.notEqual(changedSession.csrf, csrf);
    csrf = changedSession.csrf;
    await noOverflow('desktop password settings'); await screenshot('settings-password-desktop.png');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/user/' + username, '#profile-header'); await loaded('.image-card');
    await noOverflow('mobile personal profile'); await screenshot('profile-mobile.png');
    await goto('/settings/profile', '#profile-form'); await noOverflow('mobile profile settings'); await screenshot('settings-profile-mobile.png');
    await goto('/settings/password', '#password-form'); await noOverflow('mobile password settings');
    await page.setViewportSize({ width: 1440, height: 1000 });
    csrf = (await api('/api/auth/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, data: {} })).csrf;
    await goto('/login?next=' + encodeURIComponent('/user/' + username), '.auth-card');
    await page.locator('#auth-username').fill('phase4-browser@example.invalid'); await page.locator('#auth-password').fill(updatedPassword); await page.locator('#auth-submit').click();
    await until(() => new URL(page.url()).pathname === '/user/' + username, 'new password and safe return route'); await loaded('#profile-header');
  });

  assert.deepEqual(errors, [], 'JavaScript errors'); assert.deepEqual(security, [], 'CSP violations'); assert.deepEqual(httpErrors, [], 'Unexpected HTTP failures');
  const report = { ok: true, checks, measurements, errors, security, http_errors: httpErrors, synthetic_data_only: true, limits: ['Focused workflows and responsive overflow checks; no accessibility audit or load test.'], cleanup: 'owned PHP/browser processes and temporary SQLite/media/session data removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await screenshot('failure.png'); } catch {} }
  const report = { ok: false, during: active, checks, measurements, error: error.stack || String(error), errors, security, http_errors: httpErrors };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise((resolve) => server.once('exit', resolve)), pause(2000)]); if (server.exitCode === null) server.kill('SIGKILL'); }
  await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
