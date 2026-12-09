#!/usr/bin/env node
// One focused local mixed-media workflow; no production or cloud data.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase5/video-ui');
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const browserBin = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-video-ui-'));
await mkdir(output, { recursive: true });
const errors = [], security = [], httpErrors = [], measurements = [];
let browser, server, page, base, serverLog = '', playback, webmPlayback;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 15000) {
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
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...process.env, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_FEATURES: '{}', APP_STORAGE_DRIVER: 'local', APP_STORAGE_PROFILE: 'local', APP_STORAGE_PROFILES: '{}' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (value) => { serverLog += value; }); server.stderr.on('data', (value) => { serverLog += value; });
  await until(async () => (await fetch(base + '/api/health')).ok, 'server readiness');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-t', '1', '-c:v', 'libx264', '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', '-y', join(scratch, 'clip.mp4')]);
  execFileSync('php', ['-r', '$im=imagecreatetruecolor(450,300);imagefill($im,0,0,imagecolorallocate($im,155,187,201));imagefilledellipse($im,320,70,70,70,imagecolorallocate($im,245,221,175));imagefilledpolygon($im,[0,300,150,100,450,300],imagecolorallocate($im,55,101,109));imagepng($im,$argv[1]);', join(scratch, 'still.png')]);
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core');
  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) security.push(message.text()); else if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', (response) => { if (response.status() >= 400) httpErrors.push({ path: new URL(response.url()).pathname, status: response.status() }); });
  let session = await api('/api/session'); const registered = await api('/api/auth/register', { method: 'POST', headers: { 'X-CSRF-Token': session.csrf }, data: { username: 'video_ui_qa', email: 'video-ui-qa@example.invalid', password: 'Video-upload-test-2026' } }); assert.equal(registered.user.username, 'video_ui_qa');
  assert.equal((await api('/api/features')).features.video_uploads, true, 'ffmpeg/probe runtime enables the video feature');
  await page.goto(base + '/upload'); await page.locator('#upload-dialog[open]').waitFor();
  assert.match(await page.locator('#upload-files').getAttribute('accept'), /video\/mp4/);
  await page.locator('#upload-files').setInputFiles([join(scratch, 'clip.mp4'), join(scratch, 'still.png')]);
  await page.locator('#upload-list .upload-video-preview svg').waitFor(); assert.equal(await page.locator('#upload-list .upload-video-preview').count(), 1); assert.equal(await page.locator('#upload-list .upload-file-preview').count(), 1); assert.equal(await page.locator('#upload-list video').count(), 0);
  await page.locator('#upload-options').evaluate((details) => { details.open = true; });
  await page.locator('#upload-title-input').fill('合成媒体批次'); await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('视频验证');
  await until(() => page.locator('#upload-submit').isEnabled(), 'mixed upload ready'); await screenshot('mixed-queue-desktop.png');
  await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
  const items = (await api('/api/images?scope=mine')).items; assert.equal(items.length, 2);
  const video = items.find((item) => item.mime === 'video/mp4'); const still = items.find((item) => item.mime === 'image/png'); assert.ok(video && still); assert.deepEqual(video.tags.map((tag) => tag.name), ['视频验证']); assert.equal(video.width, 320); assert.equal(video.height, 180);
  await page.locator('#upload-code-format').selectOption('html'); let embedCode = await page.locator('#upload-code-output').inputValue(); assert.match(embedCode, /<video controls preload="metadata"/); assert.match(embedCode, /<img src=/);
  const poster = await page.request.get(video.medium_url); assert.equal(poster.status(), 200); assert.match(poster.headers()['content-type'], /^image\/png/);
  await page.locator('#upload-dialog [data-close]').click(); await page.goto(base + '/mine'); await page.locator('.video-card').waitFor();
  const card = page.locator('.video-card'); assert.match(await card.locator('.media-type-badge').innerText(), /视频/); assert.match(await card.locator('img').getAttribute('src'), new RegExp('/media/' + video.id + '/(?:medium|thumb)$'));
  await card.locator('.image-card-link').click(); await page.locator('video.media').waitFor();
  const player = await page.locator('video.media').elementHandle();
  let properties = await player.evaluate((node) => ({ controls: node.controls, autoplay: node.autoplay, poster: node.poster, src: node.getAttribute('src'), paused: node.paused }));
  assert.equal(properties.controls, true); assert.equal(properties.autoplay, false); assert.equal(properties.paused, true); assert.equal(properties.src, video.url); assert.equal(properties.poster, video.medium_url);
  assert.match(await page.locator('.viewer-info').innerText(), /类型\s*视频/);
  playback = await player.evaluate(async (node) => {
    const canPlay = node.canPlayType('video/mp4; codecs="avc1.42E01E"');
    const finished = await new Promise((resolve) => {
      if (node.readyState >= 1 || node.error) return resolve(true);
      const timer = setTimeout(() => resolve(false), 7000);
      node.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(true); }, { once: true });
      node.addEventListener('error', () => { clearTimeout(timer); resolve(true); }, { once: true });
    });
    let played = false, playError = '';
    if (node.readyState >= 1 && !node.error) {
      try { node.muted = true; await node.play(); await new Promise((resolve) => setTimeout(resolve, 180)); played = node.currentTime > 0; node.pause(); } catch (error) { playError = error.message; }
    }
    return { can_play_type: canPlay, metadata_event_completed: finished, ready_state: node.readyState, width: node.videoWidth, height: node.videoHeight, error_code: node.error?.code || null, played, play_error: playError };
  });
  if (playback.can_play_type) { assert.ok(playback.ready_state >= 1 && !playback.error_code, JSON.stringify(playback)); assert.equal(playback.width, 320); assert.equal(playback.height, 180); assert.equal(playback.played, true, JSON.stringify(playback)); }
  else if (playback.error_code) { await page.locator('.video-playback-note').waitFor({ state: 'visible' }); }
  await screenshot('video-viewer-desktop.png');
  await page.locator('.viewer-tabs').getByRole('button', { name: '嵌入代码', exact: true }).click(); await page.locator('#image-embed-format').selectOption('html'); embedCode = await page.locator('[data-panel="embed"] textarea').inputValue(); assert.match(embedCode, /^<video controls/); assert.ok(!embedCode.startsWith('<img'));
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, video: document.querySelector('video.media').getBoundingClientRect().width })); assert.ok(mobile.scroll <= mobile.width); assert.ok(mobile.video <= mobile.width); measurements.push({ label: 'mobile video detail', ...mobile }); await screenshot('video-viewer-mobile.png');
  // Keep a handle to the detached element so cleanup can be verified after SPA navigation.
  await page.locator('.viewer-owner a').click(); await page.locator('#profile-header').waitFor();
  const stopped = await player.evaluate((node) => ({ paused: node.paused, src: node.getAttribute('src') })); assert.equal(stopped.paused, true); assert.equal(stopped.src, null);
  await page.locator(`a.image-card-link[href="/image/${still.id}"]`).click(); await page.locator('img.media').waitFor(); assert.equal(await page.locator('video.media').count(), 0); assert.equal(await page.locator('img.media').getAttribute('src'), still.medium_url); assert.match(await page.locator('.viewer-info').innerText(), /类型\s*图片/);
  // Resolve the installed browser's H.264 gap with one codec it advertises.
  // This is a positive native-player check, not an all-codec matrix.
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10', '-t', '1', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '4', '-b:v', '220k', '-pix_fmt', 'yuv420p', '-an', '-y', join(scratch, 'clip.webm')]);
  const webmResult = await api('/api/images', { method: 'POST', headers: { 'X-CSRF-Token': registered.csrf }, multipart: { source: { name: 'clip.webm', mimeType: 'video/webm', buffer: await readFile(join(scratch, 'clip.webm')) }, title: '原生 WebM 播放验证' } });
  const webm = webmResult.items[0]; assert.equal(webm.mime, 'video/webm');
  await page.goto(base + '/image/' + webm.id); await page.locator('video.media').waitFor(); const webmPlayer = await page.locator('video.media').elementHandle();
  webmPlayback = await webmPlayer.evaluate(async (node) => {
    const canPlay = node.canPlayType('video/webm; codecs="vp8"');
    await new Promise((resolve) => { if (node.readyState >= 1 || node.error) return resolve(); const timer = setTimeout(resolve, 7000); node.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(); }, { once: true }); node.addEventListener('error', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    let played = false, playError = '';
    if (node.readyState >= 1 && !node.error) { try { node.muted = true; await node.play(); await new Promise((resolve) => setTimeout(resolve, 220)); played = node.currentTime > 0; node.pause(); } catch (error) { playError = error.message; } }
    return { can_play_type: canPlay, ready_state: node.readyState, width: node.videoWidth, height: node.videoHeight, error_code: node.error?.code || null, current_time: node.currentTime, played, paused_after_check: node.paused, play_error: playError };
  });
  assert.ok(webmPlayback.can_play_type, 'installed Chromium advertises VP8 WebM'); assert.ok(webmPlayback.ready_state >= 1 && !webmPlayback.error_code, JSON.stringify(webmPlayback)); assert.equal(webmPlayback.width, 320); assert.equal(webmPlayback.height, 180); assert.equal(webmPlayback.played, true, JSON.stringify(webmPlayback)); assert.equal(webmPlayback.paused_after_check, true);
  await screenshot('webm-native-playback-mobile.png');
  await page.locator('.viewer-owner a').click(); await page.locator('#profile-header').waitFor(); const webmStopped = await webmPlayer.evaluate((node) => ({ paused: node.paused, src: node.getAttribute('src') })); assert.equal(webmStopped.paused, true); assert.equal(webmStopped.src, null);
  assert.deepEqual(errors, []); assert.deepEqual(security, []); assert.deepEqual(httpErrors, []);
  const report = { ok: true, checks: ['mixed MP4/PNG queue uses a video placeholder and PNG preview; upload creates PNG video posters, video/player/embed markup and keeps image behavior; SPA navigation clears and pauses the old player'], playback, webm_playback: webmPlayback, measurements, errors, security, http_errors: httpErrors, synthetic_data_only: true, storage_driver: 'forced local; no cloud write', external_network_requested: false, limits: ['synthetic H.264 MP4 presentation/fallback, VP8 WebM native playback and PNG only; no all-container/codec equivalence claim', 'native playback support is reported from the actual installed browser'], cleanup: 'owned PHP/browser processes and temporary video/image/database files removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await screenshot('failure.png'); } catch {} }
  const report = { ok: false, error: error.stack || String(error), playback, webm_playback: webmPlayback, measurements, errors, security, http_errors: httpErrors };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server && server.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise((resolve) => server.once('exit', resolve)), pause(2000)]); if (server.exitCode === null) server.kill('SIGKILL'); }
  await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
