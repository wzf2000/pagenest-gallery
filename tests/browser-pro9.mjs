#!/usr/bin/env node
// Focused Pro integration browser QA. External providers are fulfilled locally.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/phase9/browser';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-pro9-browser-'));
const varDir = join(scratch, 'runtime');
const password = 'Pro-browser-fixture-password#2026';
const groups = [], layouts = [], jsErrors = [], cspErrors = [], httpErrors = [], unexpectedExternal = [], statistics = [], challengeScripts = [];
let browser, server, page, context, member, memberContext, managerContext, guestContext, base, csrf, active = 'setup', serverLog = '';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
await mkdir(output, { recursive: true });
async function until(fn, label, ms = 15000) {
  let last; const deadline = Date.now() + ms;
  while (Date.now() < deadline) { try { if (await fn()) return; } catch (error) { last = error; } await pause(60); }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function record(label, fn) { active = label; console.log('RUN: ' + label); await fn(); groups.push(label); }
function observe(target) {
  target.on('pageerror', error => jsErrors.push({ during: active, message: error.message }));
  target.on('console', message => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) cspErrors.push({ during: active, message: message.text() }); });
  target.on('response', response => { if (response.status() >= 400) httpErrors.push({ during: active, status: response.status(), path: new URL(response.url()).pathname }); });
}
const challengeFixture = `globalThis.__challengeWidgets={};globalThis.__challengeResets=0;let next=0;globalThis.turnstile={render(node,options){let id=String(++next);globalThis.__challengeWidgets[id]=options;let text=document.createElement('span');text.textContent='Local CAPTCHA fixture';node.append(text);return id;},reset(){globalThis.__challengeResets++;},remove(id){delete globalThis.__challengeWidgets[id];}};`;
async function newContext(viewport = { width: 1440, height: 1000 }) {
  const value = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'zh-CN' });
  await value.addInitScript(() => { window.__nativeShares = []; Object.defineProperty(navigator, 'share', { configurable: true, value: async data => { window.__nativeShares.push(data); } }); Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true }); });
  await value.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === base) return route.continue();
    if (url.origin === 'https://challenges.cloudflare.com' && url.pathname === '/turnstile/v0/api.js') { challengeScripts.push({ path: url.pathname }); return route.fulfill({ status: 200, contentType: 'application/javascript', body: challengeFixture }); }
    if (url.href === 'https://plausible.io/api/event') {
      if (request.method() === 'POST') statistics.push({ body: request.postDataJSON(), headers: await request.allHeaders() });
      return route.fulfill({ status: request.method() === 'OPTIONS' ? 204 : 202, headers: { 'access-control-allow-origin': base, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST,OPTIONS' }, body: request.method() === 'OPTIONS' ? '' : '{}' });
    }
    unexpectedExternal.push({ origin: url.origin, path: url.pathname }); return route.abort();
  });
  return value;
}
async function api(target, path, options = {}, status = 200) {
  const response = await target.request.fetch(base + path, options); assert.equal(response.status(), status, `${options.method || 'GET'} ${path}: ${await response.text()}`); return response.json();
}
function mutate(path, body, method = 'POST', status = 200) { return api(page, path, { method, headers: { 'X-CSRF-Token': csrf }, data: body }, status); }
async function register(target, username) { const session = await api(target, '/api/session'); return api(target, '/api/auth/register', { method: 'POST', headers: { 'X-CSRF-Token': session.csrf }, data: { username, email: username + '@example.test', password } }, 201); }
async function goto(path, selector, target = page) { await target.goto(base + path); if (selector) await target.locator(selector).first().waitFor(); }
async function capture(name, label, target = page) {
  await target.evaluate(async () => { await Promise.all([...document.images].filter(image => image.getBoundingClientRect().height > 0 && image.getBoundingClientRect().top < innerHeight).map(image => image.decode().catch(() => {}))); });
  const box = await target.evaluate(() => { const toggle=document.querySelector('#top-left-toggle'), nav=document.querySelector('.top-bar-left'), a=toggle?.getBoundingClientRect(), b=nav?.getBoundingClientRect(); return { width:innerWidth,scroll:document.documentElement.scrollWidth,header:document.querySelector('#top-bar')?.getBoundingClientRect().height,sidebar_count:document.querySelectorAll('.sidebar,#app-sidebar').length,desktop_menu_overlap:innerWidth>=768&&getComputedStyle(toggle).display!=='none'&&b?.width>0&&b.left<a.right }; });
  await target.screenshot({ path: join(output, name), fullPage: false }); assert.ok(box.scroll <= box.width, `${label}: overflow ${JSON.stringify(box)}`); assert.equal(box.sidebar_count, 0); assert.equal(box.desktop_menu_overlap,false,'desktop language menu leaves navigation room'); if (box.header > 0) assert.ok(Math.abs(box.header - 50) <= 1, label + ': shared header'); layouts.push({ label, ...box });
}
async function save(form, endpoint, method = 'PATCH') {
  const response = page.waitForResponse(response => new URL(response.url()).pathname === endpoint && response.request().method() === method);
  await page.locator(form + ' button[type="submit"]').click(); assert.equal((await response).status(), 200);
}
function sql(program, ...args) { return execFileSync('php', ['-r', program, join(varDir, 'gallery.sqlite'), ...args], { encoding: 'utf8' }); }
async function imageCount() { return Number(sql('$d=new PDO("sqlite:".$argv[1]);echo $d->query("SELECT COUNT(*) FROM images")->fetchColumn();')); }

try {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject)); const port = listener.address().port; await new Promise(resolve => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  const authFile = join(scratch, 'captcha-fixture.json'); await writeFile(authFile, JSON.stringify({ provider: 'turnstile', site_key: 'fixture-public-site-key', secret: 'fixture-private-placeholder-secret', timeout: 1 }), { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('APP_'))); Object.assign(env, { APP_VAR_DIR: varDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'gallery', APP_CAPTCHA_AUTH_FILE: authFile, APP_FEATURES: '{}' });
  server = spawn('php', ['-d', 'disable_functions=curl_init,curl_exec,curl_multi_init,curl_multi_exec,fsockopen,pfsockopen,stream_socket_client,socket_create,mail', '-d', 'allow_url_fopen=0', '-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', new URL(base).host, '-t', 'public', 'public/router.php'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', value => { serverLog += value; }); server.stderr.on('data', value => { serverLog += value; }); await until(async () => (await fetch(base + '/api/health')).ok, 'PHP readiness');
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  context = await newContext(); page = await context.newPage(); observe(page); const admin = await register(page, 'pro9_admin'); csrf = admin.csrf;
  memberContext = await newContext(); member = await memberContext.newPage(); observe(member); const account = await register(member, 'pro9_member');
  managerContext = await newContext(); const manager = await managerContext.newPage(); observe(manager); const managed = await register(manager, 'pro9_manager');
  sql('$d=new PDO("sqlite:".$argv[1]);$q=$d->prepare("UPDATE users SET role=? WHERE id=?");$q->execute(["admin",$argv[2]]);$q->execute(["manager",$argv[3]]);', admin.user.id, managed.user.id);
  const picture = join(scratch, 'scene.png'); execFileSync('php', ['-r', '$i=imagecreatetruecolor(640,400);imagefill($i,0,0,imagecolorallocate($i,65,105,120));imagefilledellipse($i,475,100,130,130,imagecolorallocate($i,245,218,157));imagestring($i,5,16,360,"SYNTHETIC PRO QA",imagecolorallocate($i,238,244,232));imagepng($i,$argv[1]);', picture]);
  let image, album, albumPath;

  await record('Disabled CAPTCHA preserves uploads; selected actions reject missing proof and the queued upload resumes once after the administrator disables the gate', async () => {
    await goto('/upload', '#upload-form', member); await member.locator('#upload-files').setInputFiles(picture); await member.locator('#upload-submit').click(); await member.locator('#upload-results .completed').waitFor(); assert.equal(challengeScripts.length, 0);
    image = (await api(member, '/api/images?scope=mine')).items[0]; assert.equal(await imageCount(), 1);
    await goto('/manage/abuse', '#abuse-settings-form'); await page.locator('[name="captcha_enabled"]').check(); for (const action of ['login', 'register', 'upload']) await page.locator(`[name="captcha_actions"][value="${action}"]`).check(); await save('#abuse-settings-form', '/api/manage/abuse');
    guestContext = await newContext({ width: 390, height: 844 }); const guest = await guestContext.newPage(); observe(guest); await goto('/login', '#auth-challenge .captcha-widget', guest); await until(() => guest.evaluate(() => Boolean(window.turnstile)), 'local challenge fixture loaded');
    await guest.locator('#auth-username').fill('pro9_member'); await guest.locator('#auth-password').fill(password); await guest.locator('#auth-submit').click(); await guest.locator('#auth-form [data-error]:not([hidden])').waitFor(); assert.match(await guest.locator('#auth-form [data-error]').innerText(), /安全验证/); assert.ok(await guest.evaluate(() => window.__challengeResets > 0)); await capture('captcha-login-mobile.png', 'mobile missing-proof login', guest);
    const guestSession = await api(guest, '/api/session'); for (const [path, body] of [['/api/auth/login', { username: 'pro9_member', password }], ['/api/auth/register', { username: 'pro9_blocked', email: 'blocked@example.test', password }]]) await api(guest, path, { method: 'POST', headers: { 'X-CSRF-Token': guestSession.csrf }, data: body }, 422);
    await goto('/upload', '#upload-challenge .captcha-widget', member); await member.locator('#upload-files').setInputFiles(picture); await member.locator('#upload-submit').click(); await member.locator('#upload-form [data-error]:not([hidden])').waitFor(); assert.match(await member.locator('#upload-form [data-error]').innerText(), /安全验证/); assert.equal(await imageCount(), 1); assert.equal(await member.locator('#upload-list .upload-queue-item').count(), 1);
    await page.locator('[name="captcha_enabled"]').uncheck(); await save('#abuse-settings-form', '/api/manage/abuse');
    // The page still has its old UI policy. A local callback only unblocks the
    // cached widget; the server gate is already OFF, so no verify call occurs.
    await member.evaluate(() => { Object.values(window.__challengeWidgets).at(-1).callback('fixture-proof-after-server-gate-disabled'); }); await member.locator('#upload-submit').click(); await member.locator('#upload-results .completed').waitFor(); assert.equal(await imageCount(), 2); assert.ok(challengeScripts.length >= 2); await guestContext.close(); guestContext = null;
    await capture('abuse-settings-desktop.png', 'desktop abuse settings');
  });

  await record('Network CIDR controls reject unsafe proxy scopes, save normalized nonlocal rules, deny manager access and expose a working profile-privacy preference', async () => {
    await goto('/manage/network', '#network-policy-form'); await page.locator('#network-trusted-proxies').fill('0.0.0.0/0'); await page.locator('#network-policy-form button[type="submit"]').click(); await page.locator('[data-network-policy] .error-box:not([hidden])').waitFor(); assert.match(await page.locator('[data-network-policy] .error-box').innerText(), /整个互联网/);
    await page.locator('#network-trusted-proxies').fill('192.0.2.0/24'); await page.getByRole('button', { name: '添加访问规则', exact: true }).click(); await page.locator('[name="rule_cidr"]').fill('198.51.100.5/24'); await page.locator('[name="rule_reason"]').fill('Synthetic nonlocal rule'); await page.getByRole('button', { name: '添加频率限制', exact: true }).click(); await page.locator('[name="limit_action"]').selectOption('login'); await page.locator('[name="limit_scope"]').selectOption('account'); await page.locator('[name="limit_window"]').selectOption('day'); await page.locator('[name="limit_maximum"]').fill('100'); await save('#network-policy-form', '/api/manage/network');
    const stored = (await api(page, '/api/manage/network')).network; assert.equal(stored.rules[0].cidr, '198.51.100.0/24'); assert.equal(await page.locator('[name="rule_cidr"]').inputValue(), '198.51.100.0/24'); await capture('network-policy-desktop.png', 'desktop normalized network policy');
    await api(manager, '/api/manage/network', {}, 403); await goto('/manage/network', null, manager); await until(async () => /管理员|权限/.test(await manager.locator('#view').innerText()), 'manager admin-only message');
    await goto('/settings/media', '#preference-profile-private', member); await member.locator('#preference-profile-private').check(); const privateSaved = member.waitForResponse(response => new URL(response.url()).pathname === '/api/account/media-preferences' && response.request().method() === 'PATCH'); await member.locator('#media-preferences-form button[type="submit"]').click(); assert.equal((await privateSaved).status(), 200);
    const anonymous = await newContext(); const outsider = await anonymous.newPage(); await api(outsider, '/api/users/pro9_member', {}, 404); await anonymous.close();
    await member.locator('#preference-profile-private').uncheck(); const visibleSaved = member.waitForResponse(response => new URL(response.url()).pathname === '/api/account/media-preferences' && response.request().method() === 'PATCH'); await member.locator('#media-preferences-form button[type="submit"]').click(); assert.equal((await visibleSaved).status(), 200);
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/manage/network', '#network-policy-form'); await capture('network-policy-mobile.png', 'mobile network policy'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await record('Custom viewer prefixes and SEO work for refresh and SPA navigation, core language switches, and device sharing keeps a stable canonical viewer URL', async () => {
    const memberCSRF = (await api(member, '/api/session')).csrf; album = (await api(member, '/api/albums', { method: 'POST', headers: { 'X-CSRF-Token': memberCSRF }, data: { title: 'Synthetic album heading', visibility: 'public' } }, 201)).album; await api(member, '/api/images/' + image.id, { method: 'PATCH', headers: { 'X-CSRF-Token': memberCSRF }, data: { album_id: album.id, title: 'Synthetic photo heading' } });
    await goto('/manage/routes', '#presentation-routes-form'); for (const [kind, value] of [['image', 'photos'], ['album', 'collections'], ['user', 'people']]) await page.locator('#presentation-' + kind).fill(value); await page.locator('#presentation-seo').check(); await page.locator('#presentation-languages-enabled').check(); await save('#presentation-routes-form', '/api/manage/presentation-routes');
    image = (await api(page, '/api/images/' + image.id)).image; album = (await api(page, '/api/albums/' + album.id)).album; const profile = (await api(page, '/api/users/pro9_member')).user;
    assert.ok(new URL(image.url_viewer).pathname.startsWith('/photos/')); assert.ok(new URL(image.url_viewer).pathname.split('/').length >= 4); await goto(new URL(image.url_viewer).pathname, '#image-viewer'); await page.reload(); await page.locator('#image-viewer').waitFor();
    await page.getByRole('button', { name: '设备分享', exact: true }).click(); await until(() => page.evaluate(() => window.__nativeShares.length === 1), 'native share fixture'); const shared = await page.evaluate(() => window.__nativeShares[0]); assert.equal(shared.url, base + '/image/' + image.id);
    await goto(albumPath || '/album/' + album.id, '.album-page-header'); albumPath = new URL(page.url()).pathname; assert.ok(albumPath.startsWith('/collections/')); await page.locator(`#listing-grid a[href*="/photos/${image.id}"]`).first().click(); await until(() => new URL(page.url()).pathname.startsWith('/photos/' + image.id), 'custom-route SPA navigation'); await page.locator('#image-viewer').waitFor(); await capture('custom-viewer-desktop.png', 'desktop SEO image viewer');
    await goto(profile.url, '#profile-header'); await page.reload(); await page.locator('#profile-header').waitFor(); assert.ok(new URL(page.url()).pathname.startsWith('/people/'));
    await page.locator('#top-left-toggle').click(); await page.locator('#interface-language').selectOption('en'); await until(() => page.evaluate(() => document.documentElement.lang === 'en'), 'English interface'); assert.match(await page.locator('#top-upload').innerText(), /Upload/);
    await page.setViewportSize({ width: 390, height: 844 }); await goto(albumPath, '.album-page-header'); await capture('custom-album-mobile.png', 'mobile custom album and English navigation'); await page.locator('#top-left-toggle').click(); await page.locator('#interface-language').selectOption('zh-CN'); await until(() => page.evaluate(() => document.documentElement.lang === 'zh-CN'), 'Chinese interface restored'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await record('Safe banners and explicit Cookie analytics opt-in send only anonymous page types and withdrawal stops further sends', async () => {
    await goto('/manage/display', '#site-display-form'); await page.locator('#display-top_banner').fill('**Synthetic notice** <script>window.proBannerProbe=1</script>'); await page.locator('#display-bottom_banner').fill('Synthetic footer [help](/page/help)'); await page.locator('#display-cookie_notice_enabled').check(); await page.locator('#display-cookie_title').fill('Synthetic Cookie choice'); await page.locator('#display-cookie_text').fill('Necessary login cookies; optional anonymous page counts.'); await page.locator('#display-analytics_provider').selectOption('plausible'); await page.locator('#display-analytics_enabled').check(); await page.locator('#display-analytics_domain').fill('gallery.example.org'); await save('#site-display-form', '/api/manage/presentation');
    await goto('/explore/recent', '#cookie-analytics'); assert.equal(statistics.length, 0); assert.equal(await page.evaluate(() => window.proBannerProbe), undefined); assert.equal(await page.locator('#site-banner-top script').count(), 0); assert.match(await page.locator('#site-banner-top').innerText(), /Synthetic notice/);
    const necessary = page.waitForResponse(response => new URL(response.url()).pathname === '/api/cookie-consent' && response.request().method() === 'POST'); await page.locator('#cookie-necessary').click(); assert.equal((await necessary).status(), 200); await pause(80); assert.equal(statistics.length, 0);
    await page.locator('#cookie-settings').click(); await page.locator('#cookie-analytics').click(); await until(() => statistics.length >= 1, 'explicit analytics opt-in');
    await goto(new URL(image.url_viewer).pathname + '?token=private-query#private-hash', '#image-viewer'); await until(() => statistics.length >= 2, 'anonymous viewer event');
    const bodies = JSON.stringify(statistics.map(item => item.body)); for (const value of [image.id, album.id, 'pro9_member', 'Synthetic photo heading', 'private-query', 'private-hash', '/photos/']) assert.equal(bodies.includes(value), false, 'analytics omitted ' + value);
    for (const event of statistics) { assert.equal(event.body.name, 'pageview'); assert.equal(event.body.domain, 'gallery.example.org'); assert.equal(event.headers.cookie, undefined); assert.equal(event.headers.referer, undefined); }
    await page.setViewportSize({ width: 390, height: 844 }); await capture('cookie-analytics-mobile.png', 'mobile banners and Cookie choices');
    await page.locator('#cookie-settings').click(); const revoke = page.waitForResponse(response => new URL(response.url()).pathname === '/api/cookie-consent' && response.request().method() === 'POST'); await page.locator('#cookie-necessary').click(); assert.equal((await revoke).status(), 200); await until(async () => (await api(page, '/api/cookie-consent')).display.cookie_notice.choice === 'necessary', 'analytics revoked'); const afterRevoke = statistics.length;
    await goto('/explore/recent', '#listing-grid'); await pause(120); assert.equal(statistics.length, afterRevoke); await capture('banners-mobile.png', 'mobile safe banners after opt-out');
    await page.setViewportSize({ width: 1440, height: 1000 }); await goto('/manage/display', '#site-display-form'); await capture('display-settings-desktop.png', 'desktop site display settings');
  });
  assert.deepEqual(jsErrors, [], 'JavaScript errors'); assert.deepEqual(cspErrors, [], 'CSP violations'); assert.deepEqual(httpErrors, [], 'Unexpected HTTP errors'); assert.deepEqual(unexpectedExternal, [], 'Unexpected external requests');
  const report = { ok: true, group_count: groups.length, groups, layout_count: layouts.length, layouts, javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, intercepted_captcha_scripts: challengeScripts.length, intercepted_statistics_events: statistics.length, actual_external_requests: 0, unexpected_external_requests: unexpectedExternal, synthetic_data_only: true, production_data_or_credentials_used: false, limits: ['CAPTCHA UI uses a local script fixture with missing-proof failures; successful queued submission is after the server gate is disabled, not a real provider-verification claim', 'Provider protocol failures and the custom-route CAPTCHA plugin workflow have separate owner reports', 'No complete translation, pixel-equivalence, load or accessibility claim'], cleanup: 'Owned browser/PHP and all temporary synthetic databases, CAPTCHA placeholders and media removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await page.screenshot({ path: join(output, 'failure.png'), fullPage: false }); } catch {} }
  const report = { ok: false, during: active, groups, layouts, error: error.stack || String(error), javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, unexpected_external_requests: unexpectedExternal };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close(); if (server?.exitCode === null) { const done = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await Promise.race([done, pause(2000)]); if (server.exitCode === null) { server.kill('SIGKILL'); await done; } } await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
