#!/usr/bin/env node
// Actual cross-origin popup/iframe upload and message validation, synthetic only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase9/plugin-browser');
const scratch = await mkdtemp(join(tmpdir(), 'gallery-plugin-pro-browser-'));
const checks = [], errors = [];
let gallery, host, browser, galleryBase = '', hostBase = '', galleryLog = '';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function port() { const server = tcpServer(); await new Promise((r) => server.listen(0, '127.0.0.1', r)); const value = server.address().port; await new Promise((r) => server.close(r)); return value; }
try {
  await mkdir(output, { recursive: true });
  host = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic editor</title></head><body><h1>Synthetic editor</h1><textarea id="editor" aria-label="Editor"></textarea><button type="button" data-gallery-upload data-target="#editor" data-mode="' + (req.url === '/iframe' ? 'iframe' : 'popup') + '">Upload</button><script src="' + galleryBase + '/assets/plugin-client.js"></script><script>window.uploads=[];document.addEventListener("gallery:uploaded",e=>window.uploads.push(e.detail));</script></body></html>');
  });
  await new Promise((r) => host.listen(0, '127.0.0.1', r)); hostBase = 'http://127.0.0.1:' + host.address().port;
  const galleryPort = await port(); galleryBase = 'http://127.0.0.1:' + galleryPort;
  const captchaFile = join(scratch, 'captcha.json');
  await writeFile(captchaFile, JSON.stringify({ provider: 'turnstile', site_key: 'fixture-public-site-key', secret: 'fixture-secret-not-real', timeout: 2 }), { mode: 0o600 });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('APP_')));
  gallery = spawn('php', ['-S', '127.0.0.1:' + galleryPort, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...clean, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: galleryBase, APP_SITE_PRIVATE: '0', APP_CAPTCHA_AUTH_FILE: captchaFile, APP_UPLOAD_PLUGIN_ORIGINS: JSON.stringify([hostBase]) }, stdio: ['ignore', 'pipe', 'pipe'] });
  gallery.stdout.on('data', (data) => galleryLog += data); gallery.stderr.on('data', (data) => galleryLog += data);
  for (let i = 0; i < 120; i++) { try { if ((await fetch(galleryBase + '/api/health')).ok) break; } catch {} if (i === 119) throw new Error('Gallery startup failed'); await pause(50); }
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const parent = await context.newPage();
  context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));
  parent.on('pageerror', (error) => errors.push(error.message));
  await parent.goto(hostBase);
  const popupReady = parent.waitForEvent('popup'); await parent.locator('[data-gallery-upload]').click(); const popup = await popupReady;
  await popup.locator('#plugin-files:enabled').waitFor();
  const channel = new URL(popup.url()).searchParams.get('channel');
  await parent.evaluate(({ channel, origin }) => {
    const peer = window.open('', 'gallery-upload-' + channel);
    const good = { type: 'gallery:plugin:result', channel, items: [{ url: origin + '/media/' + 'a'.repeat(20) + '/original', viewer_url: origin + '/image/' + 'a'.repeat(20), thumb_url: origin + '/media/' + 'a'.repeat(20) + '/thumb', title: 'forged' }] };
    window.dispatchEvent(new MessageEvent('message', { origin: 'https://untrusted.invalid', source: peer, data: good }));
    window.dispatchEvent(new MessageEvent('message', { origin, source: window, data: good }));
    window.dispatchEvent(new MessageEvent('message', { origin, source: peer, data: { ...good, channel: '0'.repeat(48) } }));
  }, { channel, origin: galleryBase });
  assert.equal(await parent.locator('#editor').inputValue(), ''); assert.equal(await parent.evaluate(() => window.uploads.length), 0);
  const png = execFileSync('php', ['-r', '$i=imagecreatetruecolor(32,24);imagefill($i,0,0,imagecolorallocate($i,35,140,195));imagepng($i);imagedestroy($i);']);
  await popup.locator('#plugin-files').setInputFiles({ name: 'synthetic-plugin.png', mimeType: 'image/png', buffer: png });
  await popup.locator('#plugin-submit').click();
  await parent.waitForFunction(() => window.uploads.length === 1);
  const result = await parent.evaluate(() => ({ text: document.querySelector('#editor').value, result: window.uploads[0] }));
  assert.match(result.text, /^!\[.*\]\(http:\/\/127\.0\.0\.1:\d+\/media\/[a-f0-9]{20}\/original\)$/);
  assert.equal(result.result.items.length, 1); assert.equal(result.result.text, result.text);
  assert.deepEqual(Object.keys(result.result.items[0]).sort(), ['thumb_url', 'title', 'url', 'viewer_url']);
  assert.equal(JSON.stringify(result).includes('delete_token'), false);
  assert.equal(await parent.locator('[data-gallery-upload]').isEnabled(), true);
  checks.push('real external popup uploads a synthetic image and inserts Markdown; forged origin, source and channel messages do not affect the editor and no guest deletion capability is returned');

  await parent.setViewportSize({ width: 390, height: 844 }); await parent.goto(hostBase + '/iframe');
  await parent.locator('[data-gallery-upload]').click();
  const frame = parent.frameLocator('dialog iframe'); await frame.locator('#plugin-files:enabled').waitFor();
  assert.ok(await parent.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await frame.locator('body').evaluate((body) => body.scrollWidth <= window.innerWidth));
  await parent.screenshot({ path: join(output, 'plugin-mobile.png') });
  await frame.locator('#plugin-files').setInputFiles({ name: 'synthetic-mobile.png', mimeType: 'image/png', buffer: png });
  await frame.locator('#plugin-submit').click(); await parent.waitForFunction(() => window.uploads.length === 1);
  assert.equal(await parent.locator('dialog').count(), 0); assert.match(await parent.locator('#editor').inputValue(), /\/media\/[a-f0-9]{20}\/original/);
  checks.push('allowed external iframe completes the same ordinary CSRF upload at 390px and closes after insertion without horizontal overflow');

  // Only controlled fixtures answer the provider and submitted upload. This
  // exercises the real plugin/CSP/captcha integration without external calls.
  const turnstile = `window.turnstile={render(root,options){this.options=options;const button=document.createElement('button');button.type='button';button.id='fixture-challenge';button.textContent='Synthetic challenge';button.onclick=()=>options.callback('fixture-proof-which-is-never-persisted');root.append(button);return 'fixture-widget'},reset(){},remove(){document.querySelector('#fixture-challenge')?.remove()}};`;
  let syntheticPosts = 0;
  const requests = [];
  await context.route('https://challenges.cloudflare.com/**', async route => {
    requests.push('captcha-script'); await route.fulfill({ status: 200, contentType: 'text/javascript', body: turnstile });
  });
  let malformed = false;
  await context.route(galleryBase + '/api/images', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    syntheticPosts++; const body = route.request().postData() || '';
    assert.match(body, /name="captcha_token"/); assert.match(body, /fixture-proof-which-is-never-persisted/);
    const id = 'e'.repeat(20);
    await route.fulfill({ status: malformed === 'server-error' ? 500 : 201, contentType: 'application/json', body: JSON.stringify(malformed ? { items: [{ id: '../invalid' }] } : {
      items: [{ id, url: galleryBase + '/media/' + id + '/original', thumb_url: galleryBase + '/media/' + id + '/thumb',
        url_viewer: galleryBase + '/pictures/' + id + '/synthetic-title', title: 'Synthetic changed viewer prefix' }],
      delete_tokens: { [id]: 'private-guest-capability-must-not-leave' }
    }) });
  });
  execFileSync('php', ['-r', '$db=new PDO("sqlite:".$argv[1]);$q=$db->prepare("INSERT INTO site_settings(name,value)VALUES(\'abuse.policy\',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value");$q->execute([$argv[2]]);', join(scratch, 'data/gallery.sqlite'), JSON.stringify({ captcha_enabled: true, captcha_actions: ['upload'], captcha_bearer_exempt: true, forbidden_words_enabled: false, forbidden_words: [] })]);
  await parent.setViewportSize({ width: 1440, height: 900 }); await parent.goto(hostBase);
  const proofPopupReady = parent.waitForEvent('popup'); await parent.locator('[data-gallery-upload]').click(); const proofPopup = await proofPopupReady;
  await proofPopup.locator('#plugin-files:enabled').waitFor();
  await proofPopup.locator('#plugin-files').setInputFiles({ name: 'synthetic-captcha.png', mimeType: 'image/png', buffer: png });
  await proofPopup.locator('#plugin-submit').click(); await proofPopup.locator('#plugin-status[data-kind="error"]').waitFor();
  assert.equal(syntheticPosts, 0);
  await proofPopup.locator('#fixture-challenge').click(); await proofPopup.locator('#plugin-submit').click();
  await parent.waitForFunction(() => window.uploads.length === 1);
  const proofResult = await parent.evaluate(() => window.uploads[0]);
  assert.equal(syntheticPosts, 1); assert.equal(proofResult.items[0].viewer_url, galleryBase + '/image/' + 'e'.repeat(20));
  assert.equal(JSON.stringify(proofResult).includes('private-guest-capability'), false); assert.equal(JSON.stringify(proofResult).includes('fixture-proof'), false);
  assert.ok(requests.length >= 1);
  checks.push('configured CAPTCHA requires an explicit solved challenge, posts one transient proof at the upload top level, and safely inserts a canonical viewer despite a server-supplied custom prefix/SEO URL without returning deletion capabilities');

  malformed = true; await parent.goto(hostBase);
  const uncertainReady = parent.waitForEvent('popup'); await parent.locator('[data-gallery-upload]').click(); const uncertain = await uncertainReady;
  await uncertain.locator('#plugin-files:enabled').waitFor();
  await uncertain.locator('#plugin-files').setInputFiles({ name: 'synthetic-response-unknown.png', mimeType: 'image/png', buffer: png });
  await uncertain.locator('#fixture-challenge').click(); await uncertain.locator('#plugin-submit').click();
  await uncertain.locator('#plugin-status[data-kind="error"]').waitFor();
  assert.equal(syntheticPosts, 2); assert.equal(await uncertain.locator('#plugin-submit').isDisabled(), true);
  await uncertain.evaluate(() => document.querySelector('#plugin-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
  assert.equal(syntheticPosts, 2); assert.match(await uncertain.locator('#plugin-status').textContent(), /不会自动重传/);
  assert.equal(await parent.evaluate(() => window.uploads.length), 0);
  await uncertain.close(); malformed = 'server-error'; await parent.goto(hostBase);
  const serverErrorReady = parent.waitForEvent('popup'); await parent.locator('[data-gallery-upload]').click(); const serverError = await serverErrorReady;
  await serverError.locator('#plugin-files:enabled').waitFor();
  await serverError.locator('#plugin-files').setInputFiles({ name: 'synthetic-server-result-unknown.png', mimeType: 'image/png', buffer: png });
  await serverError.locator('#fixture-challenge').click(); await serverError.locator('#plugin-submit').click();
  await serverError.locator('#plugin-status[data-kind="error"]').waitFor();
  assert.equal(syntheticPosts, 3); assert.equal(await serverError.locator('#plugin-submit').isDisabled(), true);
  await serverError.evaluate(() => document.querySelector('#plugin-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
  assert.equal(syntheticPosts, 3);
  checks.push('accepted-but-invalid records and ambiguous server errors lock re-submission and direct the user to verify the existing upload rather than silently creating another image');

  assert.deepEqual(errors, []);
} finally {
  if (browser) await browser.close();
  if (gallery && gallery.exitCode === null) { gallery.kill('SIGTERM'); await new Promise((r) => gallery.once('exit', r)); }
  if (host) await new Promise((r) => host.close(r));
  await rm(scratch, { recursive: true, force: true });
  await writeFile(join(output, 'report.json'), JSON.stringify({ ok: checks.length === 4 && errors.length === 0, synthetic_data_only: true, checks, groups: checks.length, javascript_errors: errors, private_user_content: false, real_captcha_verification: false, real_external_requests: 0, cleanup: 'owned browser, PHP/parent servers and synthetic runtime removed' }, null, 2) + '\n');
}
console.log('PASS: ' + checks.length + ' real plugin browser groups');
