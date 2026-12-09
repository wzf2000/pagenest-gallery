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
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/ux12/viewer-pagination';
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const executablePath = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-viewer-pagination12-'));
const report = { format: 'gallery-viewer-pagination12-v1', ok: false, groups: [], synthetic_only: true,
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
  const privateIds = execFileSync('python3', ['-c', `
import sys,json,sqlite3,datetime
j=json.load(sys.stdin);db=sqlite3.connect(sys.argv[1]);db.row_factory=sqlite3.Row
user=dict(db.execute('SELECT * FROM users WHERE id=?',(j['owner'],)).fetchone())
image=dict(db.execute('SELECT * FROM images WHERE id=?',(j['image'],)).fetchone())
album=dict(db.execute('SELECT * FROM albums WHERE id=?',(j['album'],)).fetchone())
def insert(table,row):
 cols=list(row);db.execute('INSERT INTO '+table+'('+','.join(cols)+') VALUES('+','.join('?'for _ in cols)+')',[row[c]for c in cols])
other=dict(user,id='f0000000000000000001',username='pagination_other',email='pagination-other@example.invalid',display_name='Synthetic other')
if 'role' in other:other['role']='user'
insert('users',other)
locked=dict(album,id='f0000000000000000002',user_id=other['id'],title='Private owner fixture',visibility='private')
if 'cover_image_id'in locked:locked['cover_image_id']=None
insert('albums',locked)
password=dict(locked,id='f0000000000000000003',title='Locked fixture',visibility='public',password_hash=user['password_hash'])
insert('albums',password)
for i in range(1,37):
 stamp=(datetime.datetime(2026,1,1,tzinfo=datetime.timezone.utc)+datetime.timedelta(minutes=i)).strftime('%Y-%m-%dT%H:%M:%SZ')
 row=dict(image,id=format(1000+i,'020x'),title='Synthetic pagination '+format(i,'02d'),created_at=stamp,updated_at=stamp,album_id=album['id']if i<=30 else None)
 insert('images',row)
hidden=[]
for i,(a,v)in enumerate([(None,'private'),(locked['id'],'public'),(password['id'],'public')],1):
 key=format(9000+i,'020x');hidden.append(key)
 row=dict(image,id=key,user_id=other['id'],album_id=a,visibility=v,title='Synthetic inaccessible '+str(i),created_at='2025-01-01T00:00:00Z')
 insert('images',row)
db.execute('DELETE FROM images WHERE id=?',(image['id'],));db.commit()
print(json.dumps(hidden))
`, join(scratch, 'var', 'gallery.sqlite')], { input: JSON.stringify({ owner: registration.user.id, image: seeded.id, album: album.id }), encoding: 'utf8' });
  const inaccessible = new Set(JSON.parse(privateIds));
  const albumPath = '/album/' + album.id + '?page=1&sort=recent';
  const firstPage = await api('/api/images?album=' + album.id + '&page=1&sort=recent');
  const secondPage = await api('/api/images?album=' + album.id + '&page=2&sort=recent');
  assert.equal(firstPage.items.length, 24); assert.equal(firstPage.total, 30); assert.equal(secondPage.items.length, 6);
  const twentyFourth = firstPage.items[23], twentyFifth = secondPage.items[0];

  await record('Listing previews choose measured DPR and crop-aware widths without an initial full-medium request', async () => {
    await go(albumPath);
    const selection = await page.locator('#listing-grid .image-card[data-id]').first().evaluate(card => {
      const image = card.galleryImage, width = card.getBoundingClientRect().width;
      const pixels = Math.ceil(Math.ceil(width * devicePixelRatio) * Math.max(1, image.width / image.height));
      return { width, pixels, expected: [320, 480, 768, 1024].find(size => size >= pixels), selected: Number(new URL(card.querySelector('img').src).searchParams.get('preview_width')) };
    });
    assert.equal(selection.selected, selection.expected); assert.equal(selection.selected, 480);
    await page.waitForFunction(() => [...document.querySelectorAll('#listing-grid img')].filter(image => { const r = image.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }).every(image => image.complete && image.naturalWidth > 0));
    const initial = mediumReads.filter(read => read.stage === stage);
    assert.ok(initial.length > 0); assert.ok(initial.every(read => read.width === String(selection.expected)), 'Initial tiles must not first read their full medium');
    assert.equal(new Set(initial.map(read => read.path)).size, initial.length, 'Each initially requested tile has exactly one medium request');
    await page.locator('[data-view-mode="natural"]').click();
    await until(async () => await page.locator('#listing-grid .image-card[data-id] img').first().evaluate(image => new URL(image.src).searchParams.get('preview_width') === '320'), 'natural width candidate');
    await page.locator('[data-view-mode="square"]').click();
    const retina = await browser.newContext({ viewport: { width: 1366, height: 620 }, deviceScaleFactor: 2, storageState: await context.storageState() });
    try {
      const tab = await retina.newPage(); await tab.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      await tab.goto(base + albumPath); await tab.locator('#listing-grid .image-card[data-id]').first().waitFor();
      await until(async () => await tab.locator('#listing-grid .image-card[data-id] img').first().evaluate(image => new URL(image.src).searchParams.get('preview_width') === '1024'), 'retina crop-aware candidate');
      report.measurements.listing_retina_preview_width = 1024;
    } finally { await retina.close(); }
    await page.locator('[data-view-mode="natural"]').click();
    await until(async () => await page.locator('#listing-grid').getAttribute('data-view') === 'natural', 'explicit natural search preference');
    await page.goto(base + '/search/images?q=Synthetic'); await page.locator('#listing-grid .image-card[data-id]').first().waitFor();
    assert.equal(await page.locator('#listing-grid').getAttribute('data-view'), 'natural', 'Search retains the explicitly selected natural layout');
    assert.equal(await page.locator('#listing-grid .image-card[data-id] img').first().evaluate(image => new URL(image.src).searchParams.get('preview_width')), '320', 'Search natural wall uses the same measured preview selector');
    await page.goto(base + '/explore/albums');
    const cover = page.locator(`.album-card a[href="/album/${album.id}"]`).first(); await cover.waitFor();
    const coverSelection = await cover.evaluate(link => {
      const card = link.closest('.album-card'), media = card.galleryCover;
      const pixels = Math.ceil(Math.ceil(card.getBoundingClientRect().width * devicePixelRatio) * Math.max(1, media.cover_width / media.cover_height / (4 / 3)));
      return { mime: media.cover_mime, expected: [320, 480, 768, 1024].find(size => size >= pixels), selected: Number(new URL(link.querySelector('img').src).searchParams.get('preview_width')) };
    });
    assert.equal(coverSelection.mime, 'image/png'); assert.equal(coverSelection.selected, coverSelection.expected);
    report.measurements.album_cover_preview_width = coverSelection.selected;
    report.measurements.listing_square_preview_width = selection.selected; report.measurements.listing_natural_preview_width = 320;
    report.measurements.listing_initial_duplicate_medium_reads = initial.length - new Set(initial.map(read => read.path)).size;
  });

  await record('Top upload preserves its album route, selected target and original gallery on close', async () => {
    await go(albumPath); await page.evaluate(() => { window.paginationFixtureUploadGrid = document.querySelector('#listing-grid'); });
    await page.locator('#top-upload').click(); await page.locator('#upload-dialog[open]').waitFor();
    await until(async () => await page.locator('#upload-album').inputValue() === album.id, 'album target selected automatically');
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, albumPath, 'Anywhere upload must not route to the standalone upload page');
    await page.locator('#upload-dialog [data-close]').click();
    await until(() => page.locator('#upload-dialog[open]').count().then(count => count === 0), 'upload panel closes');
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, albumPath);
    assert.equal(await page.evaluate(() => document.querySelector('#listing-grid') === window.paginationFixtureUploadGrid), true, 'Closing anywhere upload retains the original gallery DOM');
  });

  await record('Album page boundary keeps visible sorting and retrieves only the adjacent page', async () => {
    await go(albumPath);
    await page.evaluate(() => { window.paginationFixtureOriginalGrid = document.querySelector('#listing-grid'); });
    const last = page.locator(`.image-card[data-id="${twentyFourth.id}"] .image-card-link`);
    await last.scrollIntoViewIfNeeded(); await pause(100);
    await last.evaluate(link => link.addEventListener('click', () => { window.paginationFixtureLeaveScroll = scrollY; }, { once: true, capture: true }));
    await last.click();
    report.measurements.return_scroll_before = await page.evaluate(() => window.paginationFixtureLeaveScroll);
    assert.ok(report.measurements.return_scroll_before > 40, 'Fixture must exercise a genuinely scrolled gallery');
    await viewer(twentyFourth.id, twentyFourth.title);
    assert.equal(await page.locator('#listing-viewer .viewer-stage img').evaluate(image => new URL(image.src).searchParams.has('preview_width')), false, 'Viewer keeps the full medium preview');
    await page.locator('#image-next').click(); await viewer(twentyFifth.id, twentyFifth.title);
    await page.locator('#image-prev').click(); await viewer(twentyFourth.id, twentyFourth.title);
    await until(() => lists.filter(item => item.album === album.id && item.page === 2).every(item => item.items !== null), 'page response observations');
    const pageTwo = lists.filter(item => item.album === album.id && item.page === 2);
    assert.equal(pageTwo.length, 1, 'Cross-page navigation should deduplicate the single adjacent-page read');
    assert.ok(lists.filter(item => item.album === album.id).every(item => item.page <= 2 && item.items <= 24), 'No full-album fetch');
    report.measurements.album_adjacent_page_reads = pageTwo.length;
  });

  await record('Two immediate next clicks advance once under the viewer navigation lock', async () => {
    await page.evaluate(() => { const next = document.querySelector('#image-next'); next.click(); next.click(); });
    await viewer(twentyFifth.id, twentyFifth.title); await pause(180);
    assert.equal(new URL(page.url()).pathname, '/image/' + twentyFifth.id);
    assert.equal(lists.filter(item => item.album === album.id && item.page === 2).length, 1);
  });

  await record('Returning restores the first-page URL, its 24 cards, and its scroll position', async () => {
    await page.waitForLoadState('networkidle');
    const beforeClose = applicationReads.length;
    await page.locator('.viewer-return').click();
    await until(() => new URL(page.url()).pathname + new URL(page.url()).search === albumPath, 'exact gallery return URL');
    await page.waitForFunction(() => document.querySelectorAll('#listing-grid .image-card').length === 24);
    await until(async () => Math.abs(await page.evaluate(() => scrollY) - report.measurements.return_scroll_before) <= 4, 'gallery scroll restoration');
    report.measurements.return_scroll_after = await page.evaluate(() => scrollY);
    assert.equal(await page.locator(`.image-card[data-id="${twentyFifth.id}"]`).count(), 0, 'Adjacent prefetch must not append cards to page one');
    assert.equal(await page.evaluate(() => document.querySelector('#listing-grid') === window.paginationFixtureOriginalGrid), true, 'Closing the listing viewer must retain its original gallery DOM');
    await pause(120);
    report.measurements.close_application_reads = applicationReads.length - beforeClose;
    assert.equal(report.measurements.close_application_reads, 0, 'Closing a listing viewer must not reload gallery APIs');
    await page.screenshot({ path: join(output, 'gallery-return.png'), fullPage: false });
  });

  await record('Browser history, child edit Escape and both viewer close controls retain the gallery', async () => {
    const open = async () => {
      await page.locator(`.image-card[data-id="${twentyFourth.id}"] .image-card-link`).click();
      await viewer(twentyFourth.id, twentyFourth.title);
    };
    const closed = async () => {
      await until(() => page.locator('#listing-viewer[open]').count().then(count => count === 0), 'listing viewer closed');
      await until(() => new URL(page.url()).pathname + new URL(page.url()).search === albumPath, 'viewer origin URL restored');
      assert.equal(await page.evaluate(() => document.querySelector('#listing-grid') === window.paginationFixtureOriginalGrid), true);
      await until(async () => Math.abs(await page.evaluate(() => scrollY) - report.measurements.return_scroll_before) <= 4, 'viewer close scroll');
    };
    await open(); await readyPreview(); await page.screenshot({ path: join(output, 'viewer-desktop.png'), fullPage: false });
    await page.goBack(); await closed();
    await page.goForward(); await viewer(twentyFourth.id, twentyFourth.title);
    await page.locator('#listing-viewer button').filter({ hasText: /^编辑$/ }).click();
    await page.locator('#image-dialog[open]').waitFor(); await page.keyboard.press('Escape');
    await until(() => page.locator('#image-dialog[open]').count().then(count => count === 0), 'child editor closed');
    assert.equal(await page.locator('#listing-viewer[open]').count(), 1, 'Escape closes only the top child editor');
    await page.keyboard.press('Escape'); await closed();
    await open(); await page.locator('#listing-viewer .listing-viewer-close').click(); await closed();
    await open(); await page.setViewportSize({ width: 390, height: 844 }); await pause(180);
    await readyPreview(); await page.screenshot({ path: join(output, 'viewer-mobile.png'), fullPage: false });
    const geometry = await page.locator('#listing-viewer').evaluate(dialog => { const r = dialog.getBoundingClientRect(); return { width: r.width, viewport: innerWidth }; });
    assert.ok(geometry.width <= geometry.viewport + 1, 'Mobile listing viewer stays inside viewport');
    report.measurements.mobile_dialog_width = geometry.width;
    await page.setViewportSize({ width: 1366, height: 620 }); await pause(180);
    await page.keyboard.press('Escape'); await closed();
  });

  await record('Profile oldest order and non-album scope retain their own cross-page context', async () => {
    const query = 'user=pagination_owner&sort=oldest&page=';
    const a = await api('/api/images?' + query + '1'), b = await api('/api/images?' + query + '2');
    assert.equal(a.total, 36); assert.equal(a.items.length, 24);
    await go('/user/pagination_owner?page=1&sort=oldest');
    await page.locator(`.image-card[data-id="${a.items[23].id}"] .image-card-link`).click(); await viewer(a.items[23].id, a.items[23].title);
    await page.locator('#image-next').click(); await viewer(b.items[0].id, b.items[0].title);
    const requested = lists.filter(item => item.user === 'pagination_owner' && item.page === 2);
    assert.equal(requested.length, 1); assert.equal(requested[0].sort, 'oldest'); assert.equal(requested[0].album, null);
  });

  await record('Private and password-parent fixtures remain absent and original files are not prefetched', async () => {
    const publicItems = await api('/api/images?page=1'); assert.equal(publicItems.total, 36);
    for (const id of inaccessible) {
      const response = await context.request.get(base + '/api/images/' + id); assert.equal(response.status(), 404);
    }
    await pause(80);
    assert.ok(lists.every(row => row.ids.every(id => !inaccessible.has(id))));
    assert.equal(originalReads.length, 0, 'Pagination should only fetch preview media, never original files');
    assert.equal(outside.length, 0); assert.deepEqual(errors, []);
    report.measurements.max_list_response_items = Math.max(...lists.map(row => row.items || 0));
    report.measurements.original_file_reads = originalReads.length;
    report.measurements.profile_adjacent_page_reads = lists.filter(item => item.user === 'pagination_owner' && item.page === 2).length;
    report.measurements.inaccessible_fixture_count = inaccessible.size;
  });

  await record('An expired tile shows a recoverable modal error without replacing the background gallery', async () => {
    await page.locator('.viewer-return').click();
    const profilePath = '/user/pagination_owner?page=1&sort=oldest';
    await until(() => new URL(page.url()).pathname + new URL(page.url()).search === profilePath, 'profile return before expiration');
    const candidate = (await api('/api/images?user=pagination_owner&sort=oldest&page=1')).items[0];
    await page.evaluate(() => { window.paginationFixtureErrorGrid = document.querySelector('#listing-grid'); });
    execFileSync('python3', ['-c', 'import sqlite3,sys;d=sqlite3.connect(sys.argv[1]);d.execute("UPDATE images SET expires_at=? WHERE id=?",("2000-01-01T00:00:00Z",sys.argv[2]));d.commit()', join(scratch, 'var/gallery.sqlite'), candidate.id]);
    await page.locator(`.image-card[data-id="${candidate.id}"] .image-card-link`).click();
    await page.locator('#listing-viewer[open] .empty-state').waitFor();
    assert.match(await page.locator('#listing-viewer .empty-state').innerText(), /图片|找到/);
    assert.equal(await page.locator('#view > .error-box').count(), 0);
    assert.equal(await page.evaluate(() => document.querySelector('#listing-grid') === window.paginationFixtureErrorGrid), true);
    await page.keyboard.press('Escape');
    await until(() => new URL(page.url()).pathname + new URL(page.url()).search === profilePath, 'error Escape returns to profile');
    assert.equal(await page.locator('#listing-viewer[open]').count(), 0);
    assert.equal(await page.evaluate(() => document.querySelector('#listing-grid') === window.paginationFixtureErrorGrid), true);
    assert.equal(await page.locator('#listing-grid .image-card').count(), 24);
    assert.deepEqual(errors, []);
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
