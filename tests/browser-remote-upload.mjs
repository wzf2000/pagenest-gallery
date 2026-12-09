#!/usr/bin/env node
// One narrow recovery workflow: rejected remote source must preserve the local queue.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase5/remote-ui');
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const browserBin = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-remote-ui-'));
await mkdir(output, { recursive: true });
const errors = [], security = [], httpErrors = [], expectedFailures = [], measurements = [];
let browser, server, page, base, serverLog = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 12000) {
  const deadline = Date.now() + timeout; let last;
  while (Date.now() < deadline) { try { if (await fn()) return; } catch (error) { last = error; } await pause(70); }
  throw new Error('Timeout: ' + label + (last ? ' (' + last.message + ')' : ''));
}
async function api(path, options = {}) {
  const response = await page.request.fetch(base + path, options);
  assert.ok(response.ok(), `${options.method || 'GET'} ${path}: ${response.status()} ${await response.text()}`);
  return response.json();
}
async function screenshot(name) {
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path: join(output, name), fullPage: false });
}
try {
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = listener.address().port; await new Promise((resolve) => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...process.env, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_FEATURES: '{}' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (value) => { serverLog += value; }); server.stderr.on('data', (value) => { serverLog += value; });
  await until(async () => (await fetch(base + '/api/health')).ok, 'server readiness');
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(450,300);imagefill($im,0,0,imagecolorallocate($im,155,187,201));imagefilledellipse($im,320,70,70,70,imagecolorallocate($im,245,221,175));imagefilledpolygon($im,[0,300,150,100,450,300],imagecolorallocate($im,55,101,109));imagepng($im,$argv[1]);', join(scratch, 'queued.png')]);
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core');
  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to|CSP/.test(message.text())) security.push(message.text());
    else if (message.type() === 'error' && !message.location().url?.includes('/api/images/from-url')) errors.push(message.text());
  });
  page.on('response', (response) => {
    if (response.status() < 400) return;
    const entry = { path: new URL(response.url()).pathname, status: response.status() };
    if (entry.path === '/api/images/from-url' && entry.status >= 400 && entry.status < 500) expectedFailures.push(entry);
    else httpErrors.push(entry);
  });
  let session = await api('/api/session'); const registered = await api('/api/auth/register', { method: 'POST', headers: { 'X-CSRF-Token': session.csrf }, data: { username: 'remote_ui_qa', email: 'remote-ui-qa@example.invalid', password: 'Remote-upload-test-2026' } }); assert.equal(registered.user.username, 'remote_ui_qa');
  await page.goto(base + '/upload'); await page.locator('#upload-dialog[open]').waitFor();
  await page.locator('#upload-files').setInputFiles(join(scratch, 'queued.png')); await page.locator('.upload-file-preview').waitFor();
  await page.locator('#upload-options').evaluate((details) => { details.open = true; });
  await page.locator('#upload-title-input').fill('网址拒绝后保留的本地图片'); await page.locator('#upload-visibility').selectOption('unlisted');
  await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('队列保留');
  await page.locator('#upload-url-section > summary').click(); await page.locator('#upload-url-input').fill('http://127.0.0.1/blocked.png');
  await until(() => page.locator('#upload-url-submit').isEnabled(), 'remote form ready'); await page.locator('#upload-url-submit').click();
  await page.locator('#upload-url-form [data-error]').waitFor({ state: 'visible' });
  assert.match(await page.locator('#upload-url-form [data-error]').innerText(), /公网|HTTP|HTTPS/);
  await until(async () => await page.locator('#upload-url-submit').isEnabled() && await page.locator('#upload-submit').isEnabled(), 'both upload forms recover after rejection');
  assert.equal(await page.locator('.upload-file-preview').count(), 1); assert.equal(await page.locator('#upload-title-input').inputValue(), '网址拒绝后保留的本地图片');
  assert.equal(await page.locator('#upload-visibility').inputValue(), 'unlisted'); assert.equal(await page.locator('#upload-form .metadata-tags-field input[name="tags"]').inputValue(), '队列保留');
  assert.equal(await page.locator('#upload-url-input').isEnabled(), true); assert.equal(await page.locator('#upload-files').isEnabled(), true);
  assert.match(await page.locator('#upload-url-status').innerText(), /未上传/); assert.deepEqual(expectedFailures, [{ path: '/api/images/from-url', status: 422 }]);
  assert.equal((await api('/api/images?scope=mine')).total, 0);
  await page.locator('#upload-url-form [data-error]').scrollIntoViewIfNeeded(); await screenshot('remote-rejected-desktop.png');
  await page.setViewportSize({ width: 390, height: 844 }); await page.locator('#upload-url-form').scrollIntoViewIfNeeded();
  const mobile = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, dialog: document.querySelector('#upload-dialog').getBoundingClientRect().width })); assert.ok(mobile.scroll <= mobile.width); assert.ok(mobile.dialog <= mobile.width); measurements.push({ label: 'mobile remote upload', ...mobile }); await screenshot('remote-rejected-mobile.png');
  await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
  const items = (await api('/api/images?scope=mine')).items; assert.equal(items.length, 1); assert.equal(items[0].title, '网址拒绝后保留的本地图片'); assert.equal(items[0].visibility, 'unlisted'); assert.deepEqual(items[0].tags.map((tag) => tag.name), ['队列保留']); assert.equal(await page.locator('.upload-file-preview').count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(security, []); assert.deepEqual(httpErrors, []);
  const report = { ok: true, checks: ['blocked loopback URL shows a recoverable error and preserves the pending local file, title, tags and visibility; the unchanged local queue then uploads successfully'], measurements, expected_failures: expectedFailures, errors, security, http_errors: httpErrors, synthetic_data_only: true, external_network_requested: false, cleanup: 'owned PHP/browser processes and temporary data removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await screenshot('failure.png'); } catch {} }
  const report = { ok: false, error: error.stack || String(error), measurements, expected_failures: expectedFailures, errors, security, http_errors: httpErrors };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise((resolve) => server.once('exit', resolve)), pause(2000)]); if (server.exitCode === null) server.kill('SIGKILL'); }
  await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
