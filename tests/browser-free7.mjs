#!/usr/bin/env node
// Focused Free-feature browser checks; only generated users/media and local fixtures.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/phase7/browser';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-free7-browser-'));
const varDir = join(scratch, 'runtime');
const checks = [], layouts = [], jsErrors = [], cspErrors = [], httpErrors = [], expectedHttpErrors = [];
const password = 'Free-browser-fixture-password#2026';
let browser, server, page, context, base, csrf, active = 'setup', serverLog = '', allowFailure = null;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
await mkdir(output, { recursive: true });
async function until(fn, label, ms = 15000) {
  let last; const deadline = Date.now() + ms;
  while (Date.now() < deadline) { try { if (await fn()) return; } catch (error) { last = error; } await pause(60); }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function record(label, fn) { active = label; console.log('RUN: ' + label); await fn(); checks.push(label); }
async function stopServer() {
  if (server?.exitCode === null) { const exit = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await Promise.race([exit, pause(2000)]); if (server.exitCode === null) { server.kill('SIGKILL'); await exit; } }
}
async function startServer(mail = false) {
  await stopServer();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_')));
  Object.assign(env, { APP_VAR_DIR: varDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'gallery', APP_FEATURES: '{}' });
  if (mail) {
    const file = join(scratch, 'mail-fixture.json');
    await writeFile(file, JSON.stringify({ host: '127.0.0.1', port: 9, encryption: 'none', allow_insecure_local: true, from_address: 'qa-sender@example.test' }), { mode: 0o600 });
    env.APP_MAIL_AUTH_FILE = file;
  }
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', new URL(base).host, '-t', 'public', 'public/router.php'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', value => { serverLog += value; }); server.stderr.on('data', value => { serverLog += value; });
  await until(async () => (await fetch(base + '/api/health')).ok, 'PHP readiness');
}
function observe(target) {
  target.on('pageerror', error => jsErrors.push({ during: active, message: error.message }));
  target.on('console', message => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) cspErrors.push({ during: active, message: message.text() }); });
  target.on('response', response => {
    if (response.status() < 400) return;
    const entry = { during: active, status: response.status(), path: new URL(response.url()).pathname };
    if (allowFailure && entry.path === allowFailure.path && entry.status === allowFailure.status) expectedHttpErrors.push(entry);
    else httpErrors.push(entry);
  });
}
async function api(path, options = {}) {
  const response = await page.request.fetch(base + path, options);
  assert.ok(response.ok(), `${options.method || 'GET'} ${path}: ${response.status()} ${await response.text()}`);
  return response.json();
}
function mutate(path, body, method = 'POST') { return api(path, { method, headers: { 'X-CSRF-Token': csrf }, data: body }); }
async function goto(path, selector) { await page.goto(base + path); if (selector) await page.locator(selector).first().waitFor(); }
async function capture(name, label) {
  await page.evaluate(async () => { await Promise.all([...document.images].filter(image => image.getBoundingClientRect().height > 0 && image.getBoundingClientRect().top < innerHeight).map(image => image.decode().catch(() => {}))); });
  const box = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, header: document.querySelector('#top-bar')?.getBoundingClientRect().height, sidebar_count: document.querySelectorAll('.sidebar,#app-sidebar').length }));
  assert.ok(box.scroll <= box.width, `${label}: overflow ${JSON.stringify(box)}`); assert.equal(box.sidebar_count, 0);
  if (!await page.locator('body').evaluate(node => node.classList.contains('page-auth'))) assert.ok(Math.abs(box.header - 50) <= 1, label + ': horizontal header');
  layouts.push({ label, ...box }); await page.screenshot({ path: join(output, name), fullPage: false });
}
async function register(name, email = name + '@example.test') {
  const result = await mutate('/api/auth/register', { username: name, email, password }); csrf = result.csrf; return result.user;
}
function sql(script, ...args) { return execFileSync('php', ['-r', script, join(varDir, 'gallery.sqlite'), ...args], { encoding: 'utf8' }); }

try {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  await startServer();
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  page = await context.newPage(); observe(page); csrf = (await api('/api/session')).csrf;
  await record('Unconfigured mail and invalid confirmation links show recoverable messages without leaking URL tokens', async () => {
    await goto('/account/password-forgot', '.account-mail-form');
    await page.locator('#account-mail-email').fill('qa-browser@example.test'); allowFailure = { path: '/api/auth/password-forgot', status: 503 };
    await page.locator('.account-mail-form button[type="submit"]').click(); await page.locator('.account-mail-form [data-error]:not([hidden])').waitFor();
    assert.match(await page.locator('.account-mail-form [data-error]').innerText(), /邮件服务尚未配置/); allowFailure = null;
    await capture('mail-unconfigured-desktop.png', 'desktop forgot-password');
    await goto('/account/password-reset#token=not-a-valid-token', '.auth-mail .error-box'); assert.equal(new URL(page.url()).hash, '');
    assert.match(await page.locator('.auth-mail').innerText(), /链接无效/);
    await startServer(true);
  });

  let user, renamed = 'free7_renamed', image, album, publicSensitive;
  const jpeg = join(scratch, 'camera.jpg');
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(640,420);imagefill($im,0,0,imagecolorallocate($im,60,104,120));imagefilledellipse($im,440,110,140,140,imagecolorallocate($im,244,212,146));imagestring($im,5,18,375,"SYNTHETIC FREE QA",imagecolorallocate($im,239,244,235));imagejpeg($im,$argv[1],85);', jpeg]);
  const originalJpeg = await readFile(jpeg); const tiff = Buffer.alloc(49);
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4); tiff.writeUInt16LE(2, 8);
  for (const [offset, tag, length, valueOffset] of [[10, 0x010f, 6, 38], [22, 0x0110, 5, 44]]) { tiff.writeUInt16LE(tag, offset); tiff.writeUInt16LE(2, offset + 2); tiff.writeUInt32LE(length, offset + 4); tiff.writeUInt32LE(valueOffset, offset + 8); }
  tiff.write('SYNTH\0', 38); tiff.write('QA-7\0', 44); const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff]); const marker = Buffer.alloc(4); marker[0] = 0xff; marker[1] = 0xe1; marker.writeUInt16BE(exif.length + 2, 2);
  await writeFile(jpeg, Buffer.concat([originalJpeg.subarray(0, 2), marker, exif, originalJpeg.subarray(2)]));
  const fixture = await readFile(jpeg);

  await record('Username changes preserve old profile links and pending email changes remain visible and cancellable', async () => {
    await goto('/signup', '#auth-form'); await page.locator('#auth-username').fill('free7_browser'); await page.locator('#auth-email').fill('free7-browser@example.test'); await page.locator('#auth-password').fill(password); await page.locator('#auth-accept-terms').check(); await page.locator('#auth-submit').click();
    await until(() => new URL(page.url()).pathname === '/', 'registration'); user = (await api('/api/session')).user; csrf = (await api('/api/session')).csrf;
    sql('$d=new PDO("sqlite:".$argv[1]);$q=$d->prepare("UPDATE users SET role=\'admin\' WHERE id=?");$q->execute([$argv[2]]);', user.id);
    await goto('/settings/profile', '#account-username-form'); await page.locator('#account-mail-username').fill(renamed); await page.locator('#account-mail-rename_password').fill(password); const renameResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/account/username' && response.request().method() === 'POST'); await page.locator('#account-username-form button[type="submit"]').click();
    assert.equal((await renameResponse).status(), 200); await until(async () => (await page.locator('.account-name').innerText()).includes(renamed), 'username updated in page'); csrf = (await api('/api/session')).csrf; assert.equal((await api('/api/session')).user?.username, renamed);
    await goto('/user/free7_browser', '#profile-header'); assert.equal(new URL(page.url()).pathname, '/user/' + renamed);
    await goto('/settings/profile', '#account-email-form'); await page.locator('#account-mail-new_email').fill('free7-new@example.test'); await page.locator('#account-mail-email_password').fill(password); await page.locator('#account-email-form button[type="submit"]').click();
    await until(async () => (await api('/api/account/profile')).profile.pending_email === 'free7-new@example.test', 'pending email');
    assert.match(await page.locator('.account-identity-settings').innerText(), /待确认邮箱：free7-new@example.test/);
    await capture('account-identity-desktop.png', 'desktop account identity');
    await page.getByRole('button', { name: '取消邮箱变更', exact: true }).click(); await until(async () => (await api('/api/account/profile')).profile.pending_email === null, 'email cancelled');
  });

  await record('Upload options persist sensitive status, expiration and safe EXIF; private media stays private', async () => {
    await goto('/upload', '#upload-form'); await page.locator('#upload-files').setInputFiles(jpeg); await page.locator('#upload-options summary').click();
    await page.locator('#upload-title-input').fill('Camera fixture private'); await page.locator('#upload-visibility').selectOption('private');
    await page.locator('#upload-expires-in').selectOption('1d'); await page.locator('#upload-exif-mode').selectOption('preserve'); await page.locator('#upload-sensitive').check(); await page.locator('#upload-deduplicate').selectOption('true');
    await page.locator('#upload-submit').click(); await page.locator('#upload-results .upload-queue-item.completed').first().waitFor();
    image = (await api('/api/images?scope=mine')).items.find(item => item.title === 'Camera fixture private'); assert.ok(image);
    assert.equal(image.sensitive, true); assert.equal(image.visibility, 'private'); assert.ok(image.expires_at); assert.equal(image.exif.make, 'SYNTH'); assert.equal(image.exif.model, 'QA-7');
    await goto('/image/' + image.id, '.image-viewer'); assert.match(await page.locator('#view').innerText(), /拍摄信息/); assert.equal(await page.locator('.sensitive-covered').count() > 0, true);
    await page.locator('.sensitive-reveal').first().click(); await until(async () => await page.locator('.sensitive-covered').count() === 0, 'sensitive reveal');
    await capture('image-details-desktop.png', 'desktop image options and EXIF');
    const guest = await browser.newContext(); const denied = await guest.request.get(base + '/media/' + image.id + '/original'); assert.equal(denied.status(), 404); await guest.close();
    album = (await mutate('/api/albums', { title: 'Free tagged album', description: 'Synthetic searchable album', visibility: 'public' })).album;
    await mutate('/api/albums/' + album.id + '/tags', { tags: ['TravelQA'] }, 'PATCH'); await mutate('/api/account/tags', { tags: ['TravelQA'] }, 'PATCH');
    sql('$d=new PDO("sqlite:".$argv[1]);$d->setAttribute(PDO::ATTR_ERRMODE,PDO::ERRMODE_EXCEPTION);$q=$d->prepare("SELECT * FROM images WHERE id=?");$q->execute([$argv[2]]);$row=$q->fetch(PDO::FETCH_ASSOC);$cols=array_keys($row);$insert=$d->prepare("INSERT INTO images (".implode(",",$cols).") VALUES (".implode(",",array_fill(0,count($cols),"?")).")");for($n=0;$n<26;$n++){$r=$row;$r["id"]=sprintf("%020x",2000+$n);$r["title"]="Public fixture ".$n;$r["visibility"]="public";$r["sensitive"]=0;$r["expires_at"]=null;$r["album_id"]=$argv[3];$insert->execute(array_values($r));}', image.id, album.id);
    const other = await browser.newContext(); const session = await (await other.request.get(base + '/api/session')).json();
    const registration = await other.request.post(base + '/api/auth/register', { headers: { 'X-CSRF-Token': session.csrf }, data: { username: 'free7_other', email: 'free7-other@example.test', password } }); assert.equal(registration.status(), 201); const own = await registration.json();
    const uploaded = await other.request.post(base + '/api/images', { headers: { 'X-CSRF-Token': own.csrf }, multipart: { source: { name: 'other.jpg', mimeType: 'image/jpeg', buffer: fixture }, title: 'Other sensitive fixture', sensitive: 'true', visibility: 'public' } }); assert.equal(uploaded.status(), 201); publicSensitive = (await uploaded.json()).items[0]; await other.close();
  });

  await record('Image, album and user search and entity-tag editors use the shared layout', async () => {
    await goto('/search/images?q=' + encodeURIComponent('user:' + renamed + ' title:Public'), '#advanced-search-form'); await until(async () => await page.locator('#listing-grid .image-card').count() === 24, 'image search cards'); await capture('search-images-desktop.png', 'desktop advanced image search');
    await goto('/search/albums?q=' + encodeURIComponent('tag:TravelQA'), '#advanced-search-form'); await until(async () => await page.locator('.album-card').count() === 1, 'album tag search');
    await goto('/search/users?q=' + encodeURIComponent('tag:TravelQA'), '#advanced-search-form'); await until(async () => (await page.locator('.taxonomy-list').innerText()).includes(renamed), 'user tag search');
    await goto('/album/' + album.id, '[data-entity-tags="album"]'); const tagForm = page.locator('form[data-entity-tags="album"]'); await tagForm.locator('input[name="tags"]').fill('TravelQA, AlbumQA'); await tagForm.locator('button[type="submit"]').click(); await until(async () => (await api('/api/albums/' + album.id + '/tags')).tags.some(tag => tag.name === 'AlbumQA'), 'album tags saved');
    await goto('/settings/profile', 'form[data-entity-tags="account"]'); const userTags = page.locator('form[data-entity-tags="account"]'); await userTags.locator('input[name="tags"]').fill('TravelQA, UserQA'); await userTags.locator('button[type="submit"]').click(); await until(async () => (await api('/api/account/tags')).tags.some(tag => tag.name === 'UserQA'), 'user tags saved');
  });

  await record('Sensitive preferences, device-specific columns, incremental loading and route cancellation work on desktop and mobile', async () => {
    await goto('/settings/media', '#media-preferences-form'); await page.locator('#preference-sensitive-mode').selectOption('hide'); await page.locator('#preference-columns-desktop').selectOption('4'); await page.locator('#preference-columns-mobile').selectOption('2'); await page.locator('#preference-pagination').selectOption('more'); await page.locator('#media-preferences-form button[type="submit"]').click();
    await until(async () => (await api('/api/account/media-preferences')).preferences.sensitive_mode === 'hide', 'media preference stored');
    await goto('/explore/recent', '#gallery-load-more'); assert.equal(await page.locator('#listing-grid .image-card').count(), 24); assert.equal(await page.locator(`a[href="/image/${publicSensitive.id}"]`).count(), 0);
    assert.equal(await page.locator('#listing-grid .image-column').count(), 4); await page.locator('#gallery-load-more').click(); await until(async () => await page.locator('#listing-grid .image-card').count() === 26, 'load more results'); await capture('gallery-preferences-desktop.png', 'desktop gallery columns');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/settings/media', '#media-preferences-form'); await capture('media-settings-mobile.png', 'mobile media settings');
    await goto('/explore/recent', '#gallery-load-more'); await until(async () => await page.locator('#listing-grid .image-column').count() === 2, 'mobile columns'); await capture('gallery-preferences-mobile.png', 'mobile compact gallery');
    await goto('/search/albums?q=' + encodeURIComponent('tag:TravelQA'), '#advanced-search-form'); await until(async () => await page.locator('.album-card').count() === 1, 'mobile album search'); await capture('search-albums-mobile.png', 'mobile advanced album search');
    await page.setViewportSize({ width: 1440, height: 1000 }); await goto('/explore/recent', '#gallery-pagination-mode'); await page.locator('#gallery-pagination-mode').selectOption('auto');
    await context.route('**/api/images?*', async route => { if (new URL(route.request().url()).searchParams.get('page') === '2') await pause(300); try { await route.continue(); } catch {} });
    await page.locator('#gallery-load-more').scrollIntoViewIfNeeded(); await page.evaluate(() => { history.pushState({}, '', '/settings/media'); dispatchEvent(new PopStateEvent('popstate')); }); await page.locator('#media-preferences-form').waitFor(); await pause(450); assert.equal(await page.locator('#listing-grid').count(), 0); await context.unroute('**/api/images?*');
  });

  await record('Administrator upload limits, storage status and explicit aggregate repair work without nested forms or mobile overflow', async () => {
    await goto('/manage/settings', '#admin-free-upload-form'); await page.locator('#free-upload-max_upload_bytes').fill('131072'); await page.locator('#free-upload-max_batch').fill('4'); await page.locator('#admin-free-upload-form button[type="submit"]').click();
    await until(async () => (await api('/api/features')).limits.max_upload_bytes === 131072, 'upload limit saved'); assert.equal((await api('/api/features')).limits.max_batch, 4);
    assert.equal(await page.locator('form form').count(), 0); const panels = page.locator('[data-admin-free]'); assert.match(await panels.innerText(), /存储配置状态/); assert.match(await panels.innerText(), /统计核对与重建/);
    await page.getByRole('button', { name: '核对统计', exact: true }).click(); await until(async () => (await page.locator('[data-admin-free-panel="maintenance"]').innerText()).includes('未修改数据'), 'statistics preview');
    await page.getByRole('button', { name: '重建统计缓存', exact: true }).click(); await until(async () => (await page.locator('[data-admin-free-panel="maintenance"]').innerText()).includes('统计缓存已重建'), 'statistics rebuilt');
    await page.locator('[data-admin-free-panel="uploads"]').scrollIntoViewIfNeeded(); await capture('admin-uploads-desktop.png', 'desktop administrator upload settings');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/manage/settings', '#admin-free-upload-form'); await page.locator('[data-admin-free-panel="storage"]').scrollIntoViewIfNeeded(); await capture('admin-storage-mobile.png', 'mobile administrator storage status');
  });
  assert.deepEqual(jsErrors, [], 'JavaScript errors'); assert.deepEqual(cspErrors, [], 'CSP errors'); assert.deepEqual(httpErrors, [], 'Unexpected HTTP errors');
  const report = { ok: true, groups: checks, group_count: checks.length, layouts, layout_count: layouts.length, javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, expected_http_errors: expectedHttpErrors, synthetic_data_only: true, real_email_sent: false, production_data_or_credentials_used: false, limits: ['Focused Free workflows; plugin and panorama have separate browser reports', 'Email queue is tested with local configuration but not delivered by this browser suite', 'No claim of production UI pixel equivalence or complete accessibility/load coverage'], cleanup: 'Owned browser/PHP and all temporary SQLite, mail fixture and generated media removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await page.screenshot({ path: join(output, 'failure.png'), fullPage: false }); } catch {} }
  const report = { ok: false, during: active, groups: checks, layouts, error: error.stack || String(error), javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, expected_http_errors: expectedHttpErrors };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close(); await stopServer(); await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
