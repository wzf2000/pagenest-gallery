#!/usr/bin/env node
// Targeted browser workflows with isolated SQLite and synthetic fixtures only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase5/browser');
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const browserBin = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-phase5-browser-'));
await mkdir(output, { recursive: true });
const checks = [], errors = [], security = [], httpErrors = [], measurements = [];
let browser, server, page, base, csrf, active = 'setup', serverLog = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 16000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { if (await fn()) return; } catch (error) { last = error; } await pause(70); }
  throw new Error('Timeout: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function record(label, fn) { active = label; console.log('RUN: ' + label); await fn(); checks.push(label); }
async function api(path, options = {}) {
  const response = await page.request.fetch(base + path, options);
  assert.ok(response.ok(), `${options.method || 'GET'} ${path}: ${response.status()} ${await response.text()}`);
  return response.json();
}
function mutate(path, data, method = 'POST') { return api(path, { method, headers: { 'X-CSRF-Token': csrf }, data }); }
async function screenshot(name) {
  await page.evaluate(async () => {
    await Promise.all([...document.images].filter((image) => { const rect = image.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight; }).map((image) => image.decode().catch(() => {})));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path: join(output, name), fullPage: false });
}
async function loaded(selector, target = page) {
  await target.locator(selector).first().waitFor();
  await target.waitForFunction(() => [...document.images].filter((image) => { const rect = image.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight; }).every((image) => image.complete && image.naturalWidth > 0));
}
async function goto(path, selector) { await page.goto(base + path); if (selector) await loaded(selector); }
async function noOverflow(label) {
  const box = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, header: document.querySelector('#top-bar').getBoundingClientRect().height, sidebars: document.querySelectorAll('.sidebar,#app-sidebar').length }));
  assert.ok(box.scroll <= box.width, `${label}: horizontal overflow ${JSON.stringify(box)}`);
  assert.ok(Math.abs(box.header - 50) <= 1, `${label}: shared horizontal navigation`);
  assert.equal(box.sidebars, 0); measurements.push({ label, ...box });
}
function observe(target) {
  target.on('pageerror', (error) => errors.push({ during: active, message: error.message }));
  target.on('console', (message) => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) security.push({ during: active, message: message.text() }); else if (message.type() === 'error') errors.push({ during: active, message: message.text() }); });
  target.on('response', (response) => { if (response.status() >= 400) httpErrors.push({ during: active, status: response.status(), path: new URL(response.url()).pathname }); });
}

try {
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core');
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port; await new Promise((resolve) => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...process.env, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'landing', APP_FEATURES: '{}', APP_GITHUB_CLIENT_ID: 'local-qa-client', APP_GITHUB_CLIENT_SECRET: 'local-qa-secret' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (value) => { serverLog += value; }); server.stderr.on('data', (value) => { serverLog += value; });
  await until(async () => (await fetch(base + '/api/health')).ok, 'PHP readiness');
  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, permissions: ['clipboard-read', 'clipboard-write'] });
  page = await context.newPage(); observe(page);
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(1000,680);$bg=imagecolorallocate($im,155,187,201);imagefill($im,0,0,$bg);imagefilledellipse($im,740,170,160,160,imagecolorallocate($im,245,221,175));imagefilledpolygon($im,[0,680,350,230,850,680],imagecolorallocate($im,55,101,109));imagefilledpolygon($im,[350,680,780,300,1000,680],imagecolorallocate($im,43,89,87));imagestring($im,4,15,650,"SYNTHETIC QA",imagecolorallocate($im,235,240,230));imagepng($im,$argv[1]);', join(scratch, 'scene.png')]);
  const fixture = await readFile(join(scratch, 'scene.png'));
  const username = 'phase5_browser', password = 'Phase-five-password-2026';

  await record('GitHub login starts a real CSRF/PKCE flow without sending test credentials to GitHub', async () => {
    let authorization;
    await context.route('https://github.com/login/oauth/authorize**', async (route) => {
      authorization = new URL(route.request().url());
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>External GitHub authorization intercepted for isolated browser QA.</body></html>' });
    });
    await goto('/login', '#auth-github'); await screenshot('login-github-desktop.png'); await page.locator('#auth-github').click();
    await until(() => Boolean(authorization), 'GitHub authorization request');
    assert.equal(authorization.hostname, 'github.com'); assert.equal(authorization.searchParams.get('client_id'), 'local-qa-client');
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256'); assert.ok(authorization.searchParams.get('state')?.length >= 32);
    assert.ok(!authorization.searchParams.get('scope')?.includes('repo')); assert.equal(authorization.searchParams.has('client_secret'), false);
    await goto('/signup', '#auth-form');
    await page.locator('#auth-username').fill(username); await page.locator('#auth-email').fill('phase5-browser@example.invalid'); await page.locator('#auth-password').fill(password); await page.locator('#auth-accept-terms').check(); await page.locator('#auth-submit').click();
    await until(() => new URL(page.url()).pathname === '/', 'registered home'); await loaded('.home-hero');
    csrf = (await api('/api/session')).csrf;
    execFileSync('php', ['-r', '$db=new PDO("sqlite:".$argv[1]);$q=$db->prepare("UPDATE users SET role=? WHERE username=?");$q->execute(["admin",$argv[2]]);', join(scratch, 'data/gallery.sqlite'), username]);
    await goto('/settings/connections', '.connections-card'); assert.match(await page.locator('.connections-card').innerText(), /GitHub/);
    await noOverflow('desktop connections'); await screenshot('connections-desktop.png');
  });

  let image, category, parentAlbum, childAlbum;
  await record('tag/category upload and edit flow reaches the matching compact image wall', async () => {
    await goto('/manage/categories', '#management-content'); await page.locator('#management-create-categories').click(); await page.locator('#management-metadata-form[data-type="categories"]').waitFor();
    await page.locator('#manage-metadata-name').fill('旅行'); await page.locator('#manage-metadata-description').fill('合成测试分类'); await page.locator('#management-metadata-form button[type="submit"]').click();
    await until(async () => (await api('/api/categories')).items.some((item) => item.name === '旅行'), 'category created through manager UI'); category = (await api('/api/categories')).items.find((item) => item.name === '旅行');
    await goto('/upload', '#upload-dialog[open]'); await page.locator('#upload-files').setInputFiles(join(scratch, 'scene.png')); await page.locator('.upload-file-preview').waitFor();
    await page.locator('#upload-options').evaluate((details) => { details.open = true; });
    await page.locator('#upload-title-input').fill('标签与分类测试');
    await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('风景, 旅行');
    await page.locator('#upload-form .metadata-category-field select[name="category_id"]').selectOption(category.id);
    await until(() => page.locator('#upload-submit').isEnabled(), 'upload metadata ready');
    await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
    image = (await api('/api/images?scope=mine')).items.find((item) => item.title === '标签与分类测试'); assert.ok(image); assert.equal(image.category.id, category.id); assert.equal(image.tags.length, 2);
    await page.locator('#upload-dialog [data-close]').click(); await goto('/image/' + image.id, '.viewer-page');
    const tag = image.tags[0]; await page.locator(`.content-tags a[href^="/tag/${tag.id}"]`).click(); await loaded('.image-card'); assert.equal(await page.locator('.image-card').count(), 1);
    await goto('/category/' + category.id, '.image-card'); assert.equal(await page.locator('.image-card').count(), 1); await noOverflow('desktop taxonomy wall'); await screenshot('taxonomy-desktop.png');
    await goto('/image/' + image.id, '.viewer-page'); await page.locator('.viewer-actions').getByRole('button', { name: '编辑', exact: true }).click(); await page.locator('#image-edit-metadata .metadata-tags-field input[name="tags"]').fill('风景, 游记');
    await page.locator('#image-edit-form button[type="submit"]').click(); await page.locator('#image-dialog').waitFor({ state: 'hidden' });
    image = (await api('/api/images/' + image.id)).image; assert.deepEqual(image.tags.map((tag) => tag.name).sort(), ['游记', '风景'].sort());
  });

  await record('nested password albums preserve breadcrumbs, explicit covers and guest unlock', async () => {
    await goto('/albums', '#profile-header');
    await page.locator('#profile-header').getByRole('button', { name: '创建相册', exact: true }).click(); await page.locator('#album-form').waitFor();
    await page.locator('#album-title').fill('上级密码相册'); await page.locator('#album-password').fill('Album-password-2026'); await page.locator('#album-form button[type="submit"]').click();
    await until(() => new URL(page.url()).pathname.startsWith('/album/'), 'parent album created'); await loaded('.album-page-header');
    parentAlbum = (await api('/api/albums/' + new URL(page.url()).pathname.split('/').pop())).album;
    await page.getByRole('button', { name: '创建子相册', exact: true }).click(); await page.locator('#album-form').waitFor(); await page.locator('#album-title').fill('子相册');
    await until(async () => await page.locator('#album-parent').inputValue() === parentAlbum.id, 'parent preselected'); await page.locator('#album-form button[type="submit"]').click();
    await until(() => new URL(page.url()).pathname !== '/album/' + parentAlbum.id && new URL(page.url()).pathname.startsWith('/album/'), 'child album created'); await loaded('.album-breadcrumbs');
    childAlbum = (await api('/api/albums/' + new URL(page.url()).pathname.split('/').pop())).album; assert.equal(childAlbum.parent_id, parentAlbum.id);
    await mutate('/api/images/' + image.id, { album_id: childAlbum.id }, 'PATCH');
    await goto('/album/' + childAlbum.id, '.image-card'); await page.getByRole('button', { name: '编辑', exact: true }).click();
    await until(async () => await page.locator('#album-cover option').count() > 1, 'cover choices'); await page.locator('#album-cover').selectOption(image.id); await page.locator('#album-form button[type="submit"]').click(); await page.locator('#album-dialog').waitFor({ state: 'hidden' });
    assert.equal((await api('/api/albums/' + childAlbum.id)).album.cover_image_id, image.id);
    await page.locator(`.album-breadcrumbs a[href="/album/${parentAlbum.id}"]`).click(); await loaded('.album-children'); assert.match(await page.locator('.album-children').innerText(), /子相册/); await screenshot('nested-album-desktop.png');
    const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } }); const guest = await guestContext.newPage(); observe(guest);
    await guest.goto(base + '/album/' + parentAlbum.id); await loaded('#album-unlock-form', guest); assert.equal(await guest.locator('.image-card').count(), 0); assert.equal(await guest.locator('.album-description').count(), 0);
    await guest.screenshot({ path: join(output, 'locked-album-mobile.png') });
    await guest.locator('#album-unlock-password').fill('Album-password-2026'); await guest.locator('#album-unlock-form button[type="submit"]').click(); await loaded('.album-children', guest);
    await guest.locator(`.album-children a[href="/album/${childAlbum.id}"]`).click(); await loaded('.image-card', guest); assert.equal(await guest.locator('.image-card').count(), 1); await guestContext.close();
  });

  await record('avatar and cover uploads update real images across desktop/mobile profile settings', async () => {
    await goto('/settings/profile', '#profile-media-settings');
    await page.locator('#profile-avatar-file').setInputFiles(join(scratch, 'scene.png'));
    await until(async () => Boolean((await api('/api/account/profile')).profile.avatar_url), 'avatar stored');
    await page.locator('#profile-cover-file').setInputFiles(join(scratch, 'scene.png'));
    await until(async () => Boolean((await api('/api/account/profile')).profile.cover_url), 'cover stored');
    await goto('/user/' + username, '#profile-header'); await loaded('.profile-avatar img'); await loaded('.profile-cover img');
    await noOverflow('desktop image profile'); await screenshot('profile-desktop.png');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/user/' + username, '#profile-header'); await loaded('.profile-cover img'); await noOverflow('mobile image profile'); await screenshot('profile-mobile.png');
    await goto('/settings/profile', '#profile-media-settings'); await noOverflow('mobile media settings'); await screenshot('profile-settings-mobile.png'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await record('administrator moderation and custom pages use horizontal management views and safe text rendering', async () => {
    await mutate('/api/manage/settings', { moderate_uploads: true }, 'PATCH');
    // Fixture is a synthetic independent user, not a production account.
    const other = await browser.newContext(); let response = await other.request.get(base + '/api/session'); let localCsrf = (await response.json()).csrf;
    response = await other.request.post(base + '/api/auth/register', { headers: { 'X-CSRF-Token': localCsrf }, data: { username: 'phase5_uploader', email: 'phase5-uploader@example.invalid', password: 'Phase-five-uploader-2026' } }); assert.equal(response.status(), 201); localCsrf = (await response.json()).csrf;
    response = await other.request.post(base + '/api/images', { headers: { 'X-CSRF-Token': localCsrf }, multipart: { source: { name: 'review.png', mimeType: 'image/png', buffer: fixture }, title: '待审核合成图片' } }); assert.equal(response.status(), 201); const pending = (await response.json()).items[0]; assert.equal(pending.moderation_status, 'pending'); await other.close();
    await goto('/manage/images?status=pending', '#management-image-filter'); await page.getByRole('checkbox', { name: '选择 待审核合成图片', exact: true }).check(); await page.locator('#management-approve').click();
    await until(async () => (await api('/api/images/' + pending.id)).image.moderation_status === 'approved', 'moderation approved');
    await noOverflow('desktop management images'); await screenshot('management-desktop.png');
    await goto('/manage/pages', '#management-content'); await page.getByRole('button', { name: '创建页面', exact: true }).click(); await page.locator('#management-page-form').waitFor();
    await page.locator('#manage-title').fill('本站使用说明'); await page.locator('#manage-slug').fill('qa-help'); await page.locator('#manage-body').fill('合成说明页面\n\n<script>window.untrustedExecuted=true</script>'); await page.locator('#management-page-form select[name="status"]').selectOption('published'); await page.locator('#management-page-form button[type="submit"]').click();
    await until(async () => (await api('/api/pages/qa-help')).page.title === '本站使用说明', 'page published'); await goto('/page/qa-help', '.public-page');
    assert.match(await page.locator('.public-page').innerText(), /<script>/); assert.equal(await page.evaluate(() => window.untrustedExecuted), undefined); assert.equal(await page.locator('.public-page script').count(), 0); await screenshot('custom-page-desktop.png');
  });

  await record('site branding changes update the actual home page and ShareX downloads a secret-free client configuration', async () => {
    await goto('/manage/settings', '#management-site-form');
    const branding = { name: '拾光图床 QA', home_title: '收藏此刻的风景', home_description: '本站合成测试的首页说明', home_cta: '立即上传图片', home_mode: 'landing', footer_text: '拾光图床 · 本地验证' };
    for (const [key, value] of Object.entries(branding)) { const field = page.locator('#manage-site-' + key); if (key === 'home_mode') await field.selectOption(value); else await field.fill(value); }
    await page.locator('#management-site-form button[type="submit"]').click();
    await until(async () => (await api('/api/site')).site.name === branding.name, 'site branding stored');
    await until(async () => await page.locator('#site-name').innerText() === branding.name, 'shared header refreshed');
    assert.equal((await page.locator('#site-footer .content-width').innerText()).trim(), branding.footer_text); await screenshot('site-settings-desktop.png');
    await goto('/', '.home-hero'); assert.equal(await page.locator('.home-hero h1').innerText(), branding.home_title); assert.match(await page.locator('.home-hero').innerText(), new RegExp(branding.home_description));
    await page.getByRole('button', { name: branding.home_cta, exact: true }).waitFor(); await noOverflow('desktop configured homepage'); await screenshot('homepage-branding-desktop.png');
    await goto('/api-v1', '#sharex-config-download'); const downloadPromise = page.waitForEvent('download'); await page.locator('#sharex-config-download').click(); const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'gallery.sxcu'); const config = JSON.parse(await readFile(await download.path(), 'utf8'));
    assert.equal(config.Headers['X-API-Key'], 'API_KEY'); assert.ok(JSON.stringify(config).includes(base + '/api/1/upload')); assert.equal(JSON.stringify(config).includes('local-qa-secret'), false);
  });

  await record('authenticator enrollment, recovery codes and the login challenge complete without exposing a partial session', async () => {
    await goto('/settings/security', '#two-factor-settings');
    await page.locator('#two-factor-setup-form [name="current_password"]').fill(password); await page.locator('#two-factor-setup-form button[type="submit"]').click();
    await page.locator('#two-factor-secret').waitFor(); const secret = (await page.locator('#two-factor-secret').innerText()).trim(); assert.match(secret, /^[A-Z2-7]{16,128}$/);
    const code = execFileSync('php', ['-r', 'require $argv[1]."/src/bootstrap.php";echo Gallery\\Totp::code($argv[2],intdiv(time(),30));', root, secret], { encoding: 'utf8' });
    await page.locator('#two-factor-enable-form [name="code"]').fill(code); await page.locator('#two-factor-enable-form button[type="submit"]').click(); await page.locator('#two-factor-recovery-codes').waitFor();
    const recovery = (await page.locator('#two-factor-recovery-codes code').allTextContents()).map((value) => value.trim()); assert.equal(recovery.length, 8);
    await noOverflow('desktop authenticator settings'); await screenshot('security-desktop.png'); csrf = (await api('/api/session')).csrf;
    await mutate('/api/auth/logout', {}); await goto('/login?next=' + encodeURIComponent('/user/' + username), '#auth-form');
    await page.locator('#auth-username').fill(username); await page.locator('#auth-password').fill(password); await page.locator('#auth-submit').click();
    await until(() => new URL(page.url()).pathname === '/account/two-factor', 'authenticator challenge'); await loaded('#two-factor-challenge-form'); assert.equal((await api('/api/session')).user, null); await screenshot('two-factor-challenge-desktop.png');
    await page.locator('#two-factor-challenge-form [name="code"]').fill(recovery[0]); await page.locator('#two-factor-challenge-form button[type="submit"]').click();
    await until(() => new URL(page.url()).pathname === '/user/' + username, 'recovery code completes login'); await loaded('#profile-header');
    assert.equal((await api('/api/session')).user.username, username); const status = await api('/api/account/two-factor'); assert.equal(status.recovery_codes_remaining, 7);
  });

  assert.deepEqual(errors, [], 'JavaScript errors'); assert.deepEqual(security, [], 'CSP violations'); assert.deepEqual(httpErrors, [], 'Unexpected HTTP failures');
  const report = { ok: true, checks, measurements, errors, security, http_errors: httpErrors, synthetic_data_only: true, production_authenticated_pages_observed: false, github_authorization: 'real local start endpoint; outbound GitHub navigation intercepted, no live provider exchange', storage_scope: 'local browser media workflow; OSS protocol covered separately', limits: ['Focused workflows, not all-format/full parity/accessibility/load verification', 'No production account, database, user media or actual external-service credentials used'], cleanup: 'owned PHP/browser processes and temporary SQLite/media/session data removed in finally' };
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
