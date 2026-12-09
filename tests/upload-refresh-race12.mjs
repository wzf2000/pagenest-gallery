#!/usr/bin/env node
// Cross-page viewer regression. All accounts, files and database rows are temporary fixtures.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/ux12/upload-refresh-race';
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const executablePath = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-viewer-pagination12-'));
const report = { format: 'gallery-upload-refresh-race12-v1', ok: false, groups: [], synthetic_only: true,
  production_or_cloud_requests: 0, real_user_data_used: false, measurements: {} };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const lists = [], errors = [], outside = [], originalReads = [], applicationReads = [], mediumReads = [];
let browser, server, page, context, base, csrf, stage = 'setup';
async function until(fn, label, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await pause(30); }
  throw new Error('Timed out: ' + label);
}
async function api(path, options = {}) {
  const response = await context.request.fetch(base + path, options);
  assert.ok(response.ok(), `Fixture API ${options.method || 'GET'} ${path.split('?')[0]} returned ${response.status()}`);
  return response.json();
}
async function record(name, work) { stage = name; await work(); report.groups.push(name); }
async function viewer(id, title) {
  await until(() => new URL(page.url()).pathname === '/image/' + id, 'viewer route');
  await page.locator('#listing-viewer[open]').waitFor();
  await until(async () => (await page.locator('.viewer-page h1').first().textContent()) === title, 'viewer title');
  await until(() => page.locator('#image-next').isEnabled(), 'viewer navigation ready');
}
async function readyPreview() {
  await page.waitForFunction(() => {
    const photo = document.querySelector('#listing-viewer .viewer-stage img');
    return photo?.complete && photo.naturalWidth > 0 && [...document.querySelectorAll('#listing-viewer .viewer-thumbnails img')].filter(image => {
      const r = image.getBoundingClientRect(); return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
    }).every(image => image.complete && image.naturalWidth > 0);
  });
  await pause(220);
}
async function go(path) {
  await page.goto(base + path);
  await page.locator('#listing-grid .image-card').first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#listing-grid .image-card').length === 24);
}

try {
  await mkdir(output, { recursive: true });
  const listener = createServer(); await new Promise((yes, no) => listener.listen(0, '127.0.0.1', yes).once('error', no));
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, APP_VAR_DIR: join(scratch, 'var'), APP_BASE_URL: base, APP_SITE_PRIVATE: '1',
    APP_HOME_MODE: 'gallery', APP_REQUIRE_EMAIL_CONFIRMATION: '0', APP_STORAGE_DRIVER: 'local', APP_STORAGE_PROFILE: 'local',
    APP_STORAGE_AUTH_FILE: '', APP_STORAGE_PROFILES: '{}', APP_GITHUB_AUTH_FILE: '', APP_MAIL_AUTH_FILE: '', APP_CAPTCHA_AUTH_FILE: '',
    APP_MEDIA_ORIGINS: '{}', APP_MEDIA_DELIVERY: 'proxy',
    APP_FEATURES: JSON.stringify({ tags: false, categories: false, remote_uploads: false, video_uploads: false }) };
  for (const key of Object.keys(env)) if (/^(?:http|https|all)_proxy$/i.test(key)) delete env[key];
  server = spawn('php', ['-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    { cwd: root, env, stdio: ['ignore', 'ignore', 'ignore'] });
  await until(async () => { try { return (await fetch(base + '/api/health')).ok; } catch { return false; } }, 'PHP readiness');
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] });
  context = await browser.newContext({ viewport: { width: 1366, height: 620 }, deviceScaleFactor: 1 });
  page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (/^https?:$/.test(url.protocol) && url.origin !== base) { outside.push(url.origin); await route.abort(); }
    else await route.continue();
  });
  page.on('request', request => {
    const url = new URL(request.url());
    if (/\/media\/[a-f0-9]{20}\/original$/.test(url.pathname)) originalReads.push(true);
    if (/\/media\/[a-f0-9]{20}\/medium$/.test(url.pathname)) mediumReads.push({ path: url.pathname, width: url.searchParams.get('preview_width'), stage });
    if (url.origin === base && request.method() === 'GET' && url.pathname.startsWith('/api/')) applicationReads.push(true);
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin !== base || url.pathname !== '/api/images' || response.request().method() !== 'GET') return;
    const row = { page: Number(url.searchParams.get('page') || '1'), album: url.searchParams.get('album'), user: url.searchParams.get('user'),
      sort: url.searchParams.get('sort') || 'recent', items: null, ids: [] };
    lists.push(row);
    response.json().then(data => { row.items = data.items?.length ?? 0; row.ids = (data.items || []).map(item => item.id); }).catch(() => {});
  });
  const session = await api('/api/session'); csrf = session.csrf;
  const registration = await api('/api/auth/register', { method: 'POST', headers: { 'X-CSRF-Token': csrf },
    data: { username: 'pagination_owner', email: 'pagination-owner@example.invalid', password: 'Synthetic-pagination-password-2026' } });
  csrf = registration.csrf;
  const album = (await api('/api/albums', { method: 'POST', headers: { 'X-CSRF-Token': csrf },
    data: { title: 'Synthetic pagination album', visibility: 'public', description: 'Temporary cross-page viewer fixtures' } })).album;
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(1600,1000);$bg=imagecolorallocate($im,207,224,221);imagefill($im,0,0,$bg);imagefilledellipse($im,1190,220,180,180,imagecolorallocate($im,245,217,154));imagefilledpolygon($im,[0,1000,550,320,1200,1000],imagecolorallocate($im,85,129,119));imagefilledpolygon($im,[500,1000,1200,470,1600,1000],imagecolorallocate($im,50,93,91));imagestring($im,5,40,930,"SYNTHETIC PAGINATION QA",imagecolorallocate($im,247,249,246));imagepng($im,$argv[1]);', join(scratch, 'fixture.png')]);
  const seeded = (await api('/api/images', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, multipart: {
    source: { name: 'synthetic-pagination.png', mimeType: 'image/png', buffer: await readFile(join(scratch, 'fixture.png')) },
    title: 'Synthetic source', album_id: album.id, visibility: 'public',
  } })).items[0];
  execFileSync('python3', ['-c', `
import sqlite3,sys
c=sqlite3.connect(sys.argv[1]);c.row_factory=sqlite3.Row
image=dict(c.execute('SELECT * FROM images WHERE id=?',(sys.argv[2],)).fetchone())
for i in range(1,24):
 row=dict(image,id=format(2000+i,'020x'),title='Synthetic boundary '+str(i),created_at='2026-01-01T00:00:00Z',updated_at='2026-01-01T00:00:00Z')
 cols=list(row);c.execute('INSERT INTO images('+','.join(cols)+') VALUES('+','.join('?'for _ in cols)+')',[row[k]for k in cols])
c.commit()
`, join(scratch, 'var', 'gallery.sqlite'), seeded.id]);
  const albumPath = '/album/' + album.id + '?page=1&sort=recent';
  await record('A real 24-to-25 upload blocks stale tiles until its delayed album refresh finishes and retains page two after viewer close', async () => {
    assert.equal((await api('/api/images?album=' + album.id)).total, 24);
    await go(albumPath); assert.equal(await page.locator('.listing-pager button').count(), 0);
    await page.locator('#top-upload').click(); await page.locator('#upload-dialog[open]').waitFor();
    await until(async () => await page.locator('#upload-album').inputValue() === album.id, 'upload target');
    await page.locator('#upload-files').setInputFiles(join(scratch, 'fixture.png'));
    await page.locator('#upload-deduplicate').selectOption('false');
    await page.locator('#upload-submit').click(); await page.locator('#upload-results .upload-queue-item').first().waitFor();
    assert.equal((await api('/api/images?album=' + album.id)).total, 25, 'The UI upload actually creates the twenty-fifth row');
    let entered = false, release;
    const gate = new Promise(resolve => { release = resolve; });
    const address = base + '/api/albums/' + album.id;
    const delayed = async route => { entered = true; await gate; await route.continue(); };
    await page.route(address, delayed);
    try {
      await page.locator('#upload-dialog [data-close]').click();
      await until(() => entered, 'post-upload album refresh reaches deterministic delay');
      await until(() => page.locator('#view').evaluate(view => view.inert && view.getAttribute('aria-busy') === 'true'), 'stale view is inert and busy before await');
      assert.equal(await page.locator('#listing-grid .image-card[data-id]').count(), 24, 'Old layout remains visible during refresh');
      assert.equal(await page.locator('.listing-pager button').count(), 0, 'Old twenty-four-item page still has no pager during delay');
      await page.evaluate(() => scrollTo(0, 0));
      const stale = await page.locator('#listing-grid .image-card-link').first().boundingBox();
      assert.ok(stale); await page.mouse.click(stale.x + stale.width / 2, stale.y + Math.min(40, stale.height / 2));
      await pause(100);
      assert.equal(await page.locator('#listing-viewer[open]').count(), 0, 'A physical click cannot open the stale tile or abort its refresh');
      assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, albumPath);
    } finally { release(); await page.unroute(address, delayed); }
    await until(() => page.locator('#view').evaluate(view => !view.inert && !view.hasAttribute('aria-busy')), 'post-upload refresh settles and restores view attributes');
    await until(() => page.locator('.listing-pager button').count().then(count => count === 2), 'new page-two pager is rendered');
    assert.equal(await page.locator('.listing-pager button').last().isEnabled(), true);
    await page.locator('#listing-grid .image-card-link').first().click(); await page.locator('#listing-viewer[open] .viewer-return').waitFor();
    await page.locator('#listing-viewer .viewer-return').click();
    await until(() => page.locator('#listing-viewer[open]').count().then(count => count === 0), 'viewer closes after refreshed tile opens');
    await until(() => new URL(page.url()).pathname + new URL(page.url()).search === albumPath, 'viewer returns to refreshed origin');
    assert.equal(await page.locator('.listing-pager button').count(), 2, 'Viewer close preserves the refreshed two-page gallery');
    assert.equal(await page.locator('.listing-pager button').last().isEnabled(), true);
    await page.locator('.listing-pager button').last().click();
    await until(() => new URL(page.url()).searchParams.get('page') === '2', 'page two remains navigable');
    await until(() => page.locator('#listing-grid .image-card[data-id]').count().then(count => count === 1), 'twenty-fifth tile is reachable on page two');
    assert.deepEqual(errors, []); assert.equal(outside.length, 0);
    report.measurements = { initial_album_count: 24, uploaded_album_count: 25, stale_tile_click_blocked: true,
      pager_buttons_after_viewer_close: 2, page_two_cards: 1, delayed_album_get: true };
  });
  report.ok = true;
} catch (error) {
  report.failure_stage = stage; report.failure = error.message;
  if (page && !page.isClosed()) {
    try { report.measurements.failure_view = await page.evaluate(() => ({ scroll: scrollY,
      max_scroll: document.documentElement.scrollHeight - innerHeight, cards: document.querySelectorAll('#listing-grid .image-card').length,
      visible_previews_ready: [...document.querySelectorAll('#listing-grid img')].filter(image => image.complete && image.naturalWidth > 0).length })); } catch {}
  }
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM'); await Promise.race([once(server, 'close'), pause(1500)]);
    if (server.exitCode === null && server.signalCode === null) { server.kill('SIGKILL'); await once(server, 'close'); }
  }
  await rm(scratch, { recursive: true, force: true });
  report.temporary_server_and_data_removed = true;
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report));
}
if (!report.ok) process.exitCode = 1;
