#!/usr/bin/env node
// Shared-extension browser workflows; all identities, assets and content are synthetic.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/phase8/browser';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-shared8-browser-'));
const varDir = join(scratch, 'runtime');
const password = 'Shared-browser-fixture-password#2026';
const groups = [], layouts = [], jsErrors = [], cspErrors = [], httpErrors = [], expectedHttp = [];
let browser, server, page, context, base, csrf, active = 'setup', serverLog = '';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
await mkdir(output, { recursive: true });
async function until(fn, label, ms = 15000) {
  let last; const deadline = Date.now() + ms;
  while (Date.now() < deadline) { try { if (await fn()) return; } catch (error) { last = error; } await pause(60); }
  throw new Error('Timed out: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function record(label, fn) { active = label; console.log('RUN: ' + label); await fn(); groups.push(label); }
async function stopServer() {
  if (server?.exitCode === null) { const exited = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await Promise.race([exited, pause(2000)]); if (server.exitCode === null) { server.kill('SIGKILL'); await exited; } }
}
async function startServer(privateSite = false) {
  await stopServer();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('APP_')));
  Object.assign(env, { APP_VAR_DIR: varDir, APP_BASE_URL: base, APP_SITE_PRIVATE: privateSite ? '1' : '0', APP_HOME_MODE: 'gallery', APP_FEATURES: '{}' });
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
    if (active.startsWith('Versioned access consent') && ((entry.path === '/api/images' && [401, 451].includes(entry.status)) || (entry.path.startsWith('/api/') && entry.status === 451))) expectedHttp.push(entry);
    else httpErrors.push(entry);
  });
}
async function request(target, path, options = {}) {
  const response = await target.request.fetch(base + path, options);
  assert.ok(response.ok(), `${options.method || 'GET'} ${path}: ${response.status()} ${await response.text()}`);
  return response.json();
}
function api(path, options = {}) { return request(page, path, options); }
function mutate(path, body, method = 'POST') { return api(path, { method, headers: { 'X-CSRF-Token': csrf }, data: body }); }
async function goto(path, selector, target = page) { await target.goto(base + path); if (selector) await target.locator(selector).first().waitFor(); }
async function capture(name, label, target = page) {
  await target.evaluate(async () => { await Promise.all([...document.images].filter(image => image.getBoundingClientRect().height > 0 && image.getBoundingClientRect().top < innerHeight).map(image => image.decode().catch(() => {}))); });
  const box = await target.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, header: document.querySelector('#top-bar')?.getBoundingClientRect().height, sidebar_count: document.querySelectorAll('.sidebar,#app-sidebar').length }));
  await target.screenshot({ path: join(output, name), fullPage: false });
  assert.ok(box.scroll <= box.width, `${label}: overflow ${JSON.stringify(box)}`); assert.equal(box.sidebar_count, 0);
  if (box.header > 0) assert.ok(Math.abs(box.header - 50) <= 1, label + ': shared horizontal navigation');
  layouts.push({ label, ...box });
}
async function uploadImage(title, bytes) {
  const data = await api('/api/images', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, multipart: { source: { name: 'synthetic-scene.png', mimeType: 'image/png', buffer: bytes }, title, visibility: 'public' } });
  assert.equal(data.items.length, 1); return data.items[0];
}
async function resource(url) { const response = await page.request.get(url); assert.equal(response.status(), 200); return response.body(); }

try {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  await startServer();
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 }); page = await context.newPage(); observe(page);
  csrf = (await api('/api/session')).csrf;
  const account = await mutate('/api/auth/register', { username: 'shared8_browser', email: 'shared8-browser@example.test', password }); csrf = account.csrf;
  execFileSync('php', ['-r', '$d=new PDO("sqlite:".$argv[1]);$q=$d->prepare("UPDATE users SET role=\'admin\' WHERE id=?");$q->execute([$argv[2]]);', join(varDir, 'gallery.sqlite'), account.user.id]);
  const picture = join(scratch, 'scene.png'), logo = join(scratch, 'logo.png'), icon = join(scratch, 'icon.png'), watermark = join(scratch, 'watermark.png');
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(800,500);imagefill($im,0,0,imagecolorallocate($im,64,105,118));imagefilledellipse($im,580,110,140,140,imagecolorallocate($im,243,215,150));imagestring($im,5,18,460,"SYNTHETIC SHARED QA",imagecolorallocate($im,238,243,230));imagepng($im,$argv[1]);$logo=imagecreatetruecolor(300,80);imagefill($logo,0,0,imagecolorallocate($logo,30,71,87));imagestring($logo,5,35,30,"SHARED QA",imagecolorallocate($logo,244,223,174));imagepng($logo,$argv[2]);$icon=imagecreatetruecolor(90,90);imagefill($icon,0,0,imagecolorallocate($icon,29,111,135));imagefilledellipse($icon,45,45,44,44,imagecolorallocate($icon,246,222,177));imagepng($icon,$argv[3]);$mark=imagecreatetruecolor(100,40);imagealphablending($mark,false);imagesavealpha($mark,true);imagefill($mark,0,0,imagecolorallocatealpha($mark,0,0,0,127));imagefilledrectangle($mark,5,5,94,34,imagecolorallocatealpha($mark,33,226,140,15));imagestring($mark,4,17,12,"QA MARK",imagecolorallocatealpha($mark,20,44,34,0));imagepng($mark,$argv[4]);', picture, logo, icon, watermark]);
  const source = await readFile(picture); const baseline = await uploadImage('Before watermark', source); const baselineMedium = await resource(baseline.medium_url);

  await record('Brand logo, favicon and transparent watermark management update the shared layout and only new derivatives', async () => {
    await goto('/manage/branding', '[data-brand-assets]');
    for (const [kind, file] of [['logo', logo], ['favicon', icon], ['watermark', watermark]]) {
      const field = page.locator('#brand-asset-' + kind); await until(() => field.isEnabled(), 'brand form ready'); await field.setInputFiles(file);
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/manage/brand-assets' && response.request().method() === 'POST');
      await page.locator('#brand-asset-' + kind + '-form button[type="submit"]').click(); assert.equal((await response).status(), 200);
      await until(async () => Boolean((await api('/api/manage/brand-assets')).assets[kind]), kind + ' stored');
    }
    await until(async () => await page.locator('#brand-logo-image').isVisible() && await page.locator('#brand-logo-image').evaluate(image => image.complete && image.naturalWidth > 0), 'new header logo');
    const faviconURL = new URL(await page.locator('#site-favicon').getAttribute('href'), base); assert.equal(faviconURL.origin, base); assert.match(faviconURL.pathname + faviconURL.search, /^\/brand-assets\/favicon\?v=[a-f0-9]+$/);
    await page.locator('#brand-watermark-enabled').check(); await page.locator('#brand-watermark-opacity').focus(); await page.locator('#brand-watermark-opacity').press('End'); await page.locator('#brand-watermark-position').selectOption('center');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/manage/watermark' && response.request().method() === 'PATCH');
    await page.locator('#brand-watermark-form button[type="submit"]').click(); assert.equal((await saved).status(), 200);
    await until(async () => (await api('/api/manage/brand-assets')).watermark.enabled, 'watermark enabled');
    const stamped = await uploadImage('After watermark', source); assert.equal(sha(await resource(stamped.url)), sha(source)); assert.notEqual(sha(await resource(stamped.medium_url)), sha(baselineMedium));
    await page.locator('#brand-watermark-form').scrollIntoViewIfNeeded(); await capture('branding-watermark-desktop.png', 'desktop brand and watermark controls');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/manage/branding', '#brand-watermark-form'); await page.locator('#brand-watermark-form').scrollIntoViewIfNeeded(); await capture('branding-watermark-mobile.png', 'mobile brand and watermark controls'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await record('Markdown editor previews safe markup, publishes the page and retains the shared desktop and mobile layout', async () => {
    await goto('/manage/pages-editor', '#content-page-editor-form');
    await page.locator('#page-editor-title').fill('Shared synthetic help'); await page.locator('#page-editor-slug').fill('shared8-help'); await page.locator('#page-editor-format').selectOption('markdown');
    await page.locator('#page-editor-body').fill('## Safe synthetic page\n\nA **formatted** paragraph and [help](https://example.test/help).\n\n- First\n- Second\n\n<script>window.sharedPageProbe=1</script>\n\n[invalid](javascript:alert(1))');
    await page.locator('#content-page-preview').click(); await page.locator('#content-page-preview-content:not([hidden])').waitFor();
    assert.equal(await page.locator('#content-page-preview-content strong').innerText(), 'formatted'); assert.equal(await page.locator('#content-page-preview-content script').count(), 0); assert.equal(await page.evaluate(() => window.sharedPageProbe), undefined);
    assert.equal(await page.locator('#content-page-preview-content a[href^="javascript:"]').count(), 0);
    await capture('page-editor-desktop.png', 'desktop safe page editor');
    await page.locator('#page-editor-status').selectOption('published'); const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/manage/pages' && response.request().method() === 'POST'); await page.locator('#content-page-editor-form button[type="submit"]').click(); assert.equal((await saved).status(), 201);
    await until(() => new URL(page.url()).pathname === '/manage/pages', 'page list after save');
    await goto('/page/shared8-help', '[data-content-page]'); assert.equal(await page.locator('[data-content-page] strong').innerText(), 'formatted'); assert.equal(await page.locator('[data-content-page] script').count(), 0); assert.equal(await page.evaluate(() => window.sharedPageProbe), undefined); await capture('public-page-desktop.png', 'desktop published content page');
    await page.setViewportSize({ width: 390, height: 844 }); await goto('/page/shared8-help', '[data-content-page]'); await capture('public-page-mobile.png', 'mobile published content page'); await page.setViewportSize({ width: 1440, height: 1000 });
  });

  await record('Versioned access consent blocks content until acknowledgement while preserving private login and repeat confirmation', async () => {
    await goto('/manage/consent', '#consent-admin-form');
    await page.locator('#consent-admin-enabled').check(); await page.locator('#consent-admin-title').fill('Synthetic access acknowledgement'); await page.locator('#consent-admin-text').fill('Please acknowledge this synthetic access notice.');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/manage/consent' && response.request().method() === 'PATCH'); await page.locator('#consent-admin-form button[type="submit"]').click(); assert.equal((await saved).status(), 200); const first = (await api('/api/consent')).consent; assert.equal(first.enabled, true);
    await capture('consent-settings-desktop.png', 'desktop access consent settings');
    await startServer(true);
    const guestContext = await browser.newContext({ viewport: { width: 390, height: 844 } }); const guest = await guestContext.newPage(); observe(guest);
    assert.equal((await guest.request.get(base + '/api/images')).status(), 451);
    await goto('/explore/recent', '#access-consent-form', guest); assert.equal(new URL(guest.url()).pathname, '/consent'); await capture('consent-mobile.png', 'mobile consent gate before login', guest);
    await guest.locator('#access-consent-age').check(); const accepted = guest.waitForResponse(response => new URL(response.url()).pathname === '/api/consent' && response.request().method() === 'POST'); await guest.locator('#access-consent-form button[type="submit"]').click(); assert.equal((await accepted).status(), 200);
    await until(() => new URL(guest.url()).pathname === '/login', 'private site still needs login'); assert.equal((await guest.request.get(base + '/api/images')).status(), 401);
    await guest.locator('#auth-username').fill('shared8_browser'); await guest.locator('#auth-password').fill(password); const login = guest.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/login' && response.request().method() === 'POST'); await guest.locator('#auth-submit').click(); assert.equal((await login).status(), 200); await until(() => new URL(guest.url()).pathname === '/explore/recent', 'acknowledged private login'); await guest.locator('#listing-grid').waitFor(); assert.equal((await guest.request.get(base + '/api/images')).status(), 200);
    await goto('/manage/consent', '#consent-admin-form'); await page.locator('#consent-admin-text').fill('Updated synthetic access notice.'); const update = page.waitForResponse(response => new URL(response.url()).pathname === '/api/manage/consent' && response.request().method() === 'PATCH'); await page.locator('#consent-admin-form button[type="submit"]').click(); assert.equal((await update).status(), 200);
    const current = (await api('/api/consent')).consent; assert.notEqual(current.version, first.version); assert.equal((await guest.request.get(base + '/api/images')).status(), 451);
    await goto('/explore/recent', '#access-consent-form', guest); assert.match(await guest.locator('#view').innerText(), /Updated synthetic/); await guest.locator('#access-consent-age').check(); const renewed = guest.waitForResponse(response => new URL(response.url()).pathname === '/api/consent' && response.request().method() === 'POST'); await guest.locator('#access-consent-form button[type="submit"]').click(); assert.equal((await renewed).status(), 200); await until(() => new URL(guest.url()).pathname === '/explore/recent', 'updated consent accepted');
    const guestSession = await request(guest, '/api/session'); const revoked = await guest.request.delete(base + '/api/consent', { headers: { 'X-CSRF-Token': guestSession.csrf } }); assert.equal(revoked.status(), 200); assert.equal((await guest.request.get(base + '/api/images')).status(), 451);
    await goto('/consent?next=/explore/recent', '#access-consent-form', guest); await guest.locator('#access-consent-decline').click(); await until(async () => (await guest.locator('#view').innerText()).includes('未确认访问'), 'visitor can decline acknowledgement'); await guestContext.close();
  });
  assert.deepEqual(jsErrors, [], 'JavaScript errors'); assert.deepEqual(cspErrors, [], 'CSP violations'); assert.deepEqual(httpErrors, [], 'Unexpected HTTP failures');
  const report = { ok: true, group_count: groups.length, groups, layout_count: layouts.length, layouts, javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, expected_http_responses: expectedHttp, synthetic_data_only: true, production_data_or_credentials_used: false, external_email_or_cloud_requests: 0, limits: ['Focused shared-extension flows, with dedicated backend suites covering additional ACL and parser failures', 'Watermark applies to new derivatives; this suite does not rebuild historical derivatives', 'No production UI pixel-equivalence claim'], cleanup: 'Owned browser/PHP processes and temporary synthetic SQLite/media/assets removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await page.screenshot({ path: join(output, 'failure.png'), fullPage: false }); } catch {} }
  const report = { ok: false, during: active, groups, layouts, error: error.stack || String(error), javascript_errors: jsErrors, csp_errors: cspErrors, unexpected_http_errors: httpErrors, expected_http_responses: expectedHttp };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close(); await stopServer(); await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
