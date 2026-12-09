#!/usr/bin/env node
// One real resumable browser workflow with an intentional third-chunk failure.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.env.QA_OUTPUT_DIR || resolve(root, '../evidence/validation/phase5/chunk-ui');
const playwright = process.env.PLAYWRIGHT_CORE_PATH || '';
const browserBin = process.env.BROWSER_BIN || '';
const scratch = await mkdtemp(join(tmpdir(), 'gallery-chunk-ui-'));
await mkdir(output, { recursive: true });
const errors = [], security = [], httpErrors = [], expectedFailures = [], unexpectedFailures = [], measurements = [];
const chunkRequests = new Map(), protocolEvents = [], imagePatches = []; let createRequests = 0, completeRequests = 0, thirdAttempts = 0, abortNextThird = true, dropNextComplete = false, lostComplete = null;
let browser, server, page, base, serverLog = '';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, timeout = 18000) {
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
  await page.evaluate(async () => { await Promise.all([...document.images].map((image) => image.decode().catch(() => {}))); await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  await page.screenshot({ path: join(output, name), fullPage: false });
}
function largePng() {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) { let value = index; for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; table[index] = value >>> 0; }
  const crc = (bytes) => { let value = 0xffffffff; for (const byte of bytes) value = table[(value ^ byte) & 255] ^ (value >>> 8); return (value ^ 0xffffffff) >>> 0; };
  const chunk = (name, data) => { const type = Buffer.from(name); const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc(Buffer.concat([type, data]))); return Buffer.concat([length, type, data, checksum]); };
  const width = 1250, height = 1250; const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) { const offset = y * (width * 3 + 1); for (let x = 0; x < width; x++) { const pixel = offset + 1 + x * 3; pixels[pixel] = 90 + Math.floor(x / width * 70); pixels[pixel + 1] = 140 + Math.floor(y / height * 50); pixels[pixel + 2] = 180; } }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}
async function queueFixture(path) {
  await page.locator('#upload-dialog[open]').waitFor(); await page.locator('#upload-files').setInputFiles(path); await page.locator('.upload-file-preview').waitFor();
  await page.locator('#upload-options').evaluate((details) => { details.open = true; }); await page.locator('#upload-title-input').fill('真实断点续传验证'); await page.locator('#upload-description').fill('仅合成 PNG，用于中断后恢复上传'); await page.locator('#upload-visibility').selectOption('unlisted'); await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('断点续传'); await until(() => page.locator('#upload-submit').isEnabled(), 'upload ready');
}
try {
  const fixture = largePng(); assert.ok(fixture.length >= 4 * 1024 * 1024 && fixture.length < 10 * 1024 * 1024); const digest = createHash('sha256').update(fixture).digest('hex'); const fixturePath = join(scratch, 'large-synthetic.png'); await writeFile(fixturePath, fixture);
  const listener = createServer(); await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', resolve).once('error', reject)); const port = listener.address().port; await new Promise((resolve) => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  server = spawn('php', ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-d', 'memory_limit=384M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'], { cwd: root, env: { ...process.env, APP_VAR_DIR: join(scratch, 'data'), APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_FEATURES: '{}', APP_STORAGE_DRIVER: 'local', APP_STORAGE_PROFILE: 'local', APP_STORAGE_PROFILES: '{}' }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (value) => { serverLog += value; }); server.stderr.on('data', (value) => { serverLog += value; }); await until(async () => (await fetch(base + '/api/health')).ok, 'server readiness');
  const { chromium } = await import(playwright ? pathToFileURL(playwright).href : 'playwright-core'); browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); page = await context.newPage();
  const thirdChunk = /\/api\/uploads\/[a-f0-9]{20}\/chunks\/3$/;
  await context.route(thirdChunk, async (route) => { thirdAttempts++; if (abortNextThird) { abortNextThird = false; await route.abort('failed'); } else await route.continue(); });
  await context.route(/\/api\/uploads\/[a-f0-9]{20}\/complete$/, async (route) => {
    if (!dropNextComplete) { await route.continue(); return; }
    dropNextComplete = false;
    const response = await route.fetch(); assert.equal(response.status(), 201); const result = await response.json(); assert.equal(result.items?.length, 1);
    lostComplete = { job_id: new URL(route.request().url()).pathname.split('/')[3], image_id: result.items[0].id, server_status: response.status() };
    // The server has committed; only this browser's success response is lost.
    await route.abort('failed');
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (/Content Security Policy|Refused to|CSP/.test(message.text())) security.push(message.text()); else if (message.type() === 'error' && !thirdChunk.test(message.location().url || '') && !(lostComplete && message.location().url?.endsWith('/api/uploads/' + lostComplete.job_id + '/complete'))) errors.push(message.text()); });
  page.on('response', (response) => { if (response.status() >= 400) httpErrors.push({ path: new URL(response.url()).pathname, status: response.status() }); });
  page.on('requestfailed', (request) => { const detail = { path: new URL(request.url()).pathname, error: request.failure()?.errorText }; if ((thirdChunk.test(request.url()) && expectedFailures.length < 2) || (lostComplete && detail.path === '/api/uploads/' + lostComplete.job_id + '/complete')) expectedFailures.push(detail); else unexpectedFailures.push(detail); });
  page.on('request', (request) => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/uploads') || request.method() === 'PATCH' && path.startsWith('/api/images/')) protocolEvents.push(request.method() + ' ' + path); if (request.method() === 'PATCH' && /^\/api\/images\/[a-f0-9]{20}$/.test(path)) imagePatches.push(path.split('/')[3]); if (request.method() === 'POST' && path === '/api/uploads') createRequests++; if (request.method() === 'POST' && /^\/api\/uploads\/[a-f0-9]{20}\/complete$/.test(path)) completeRequests++; if (request.method() === 'PUT' && /\/chunks\/[0-9]+$/.test(path)) chunkRequests.set(path, (chunkRequests.get(path) || 0) + 1); });
  const session = await api('/api/session'); const registered = await api('/api/auth/register', { method: 'POST', headers: { 'X-CSRF-Token': session.csrf }, data: { username: 'chunk_ui_qa', email: 'chunk-ui-qa@example.invalid', password: 'Chunk-upload-test-2026' } }); assert.equal((await api('/api/features')).features.chunked_uploads, true);
  await page.goto(base + '/upload'); await queueFixture(fixturePath); await page.locator('#upload-submit').click(); await page.locator('#upload-form [data-error]').waitFor({ state: 'visible' }); await page.locator('#upload-resume-cancel').waitFor({ state: 'visible' });
  await until(() => page.locator('#upload-submit').isEnabled(), 'form recovered after intentional network failure'); assert.equal(await page.locator('.upload-file-preview').count(), 1); assert.match(await page.locator('#upload-status').innerText(), /暂停|保留|继续/); assert.equal(await page.locator('#upload-title-input').inputValue(), '真实断点续传验证');
  const records = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('gallery-upload-resume:')).map(([key, value]) => ({ key, value: JSON.parse(value) }))); assert.equal(records.length, 1); const record = records[0].value;
  assert.deepEqual(Object.keys(record).sort(), ['fields_hash', 'id', 'sha256', 'user_id']); assert.match(record.id, /^[a-f0-9]{20}$/); assert.equal(record.sha256, digest); assert.equal(record.user_id, registered.user.id); assert.match(record.fields_hash, /^[a-f0-9]{64}$/); assert.ok(!JSON.stringify(records).includes(registered.csrf));
  const partial = (await api('/api/uploads/' + record.id)).upload; assert.deepEqual(partial.received, [1, 2]); assert.equal((await api('/api/images?scope=mine')).total, 0); assert.equal(createRequests, 1); await page.locator('#upload-resume-controls').scrollIntoViewIfNeeded(); await screenshot('chunk-paused-desktop.png');
  // A reload removes the JS memory cache; reselecting the same bytes and fields
  // must resume from localStorage and the server's accepted chunk indexes.
  await page.reload(); await queueFixture(fixturePath); await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, dialog: document.querySelector('#upload-dialog').getBoundingClientRect().width })); assert.ok(mobile.scroll <= mobile.width && mobile.dialog <= mobile.width); measurements.push({ label: 'mobile chunk queue', ...mobile });
  await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
  const images = (await api('/api/images?scope=mine')).items; assert.equal(images.length, 1); assert.equal(images[0].title, '真实断点续传验证'); assert.equal(images[0].description, '仅合成 PNG，用于中断后恢复上传'); assert.equal(images[0].visibility, 'unlisted'); assert.deepEqual(images[0].tags.map((tag) => tag.name), ['断点续传']); assert.equal(images[0].width, 1250); assert.equal(images[0].height, 1250);
  assert.equal(createRequests, 1, 'resume reuses the original upload job'); assert.equal(completeRequests, 1); assert.equal(thirdAttempts, 2); const totalChunks = Math.ceil(fixture.length / 1048576);
  for (let index = 1; index <= totalChunks; index++) assert.equal(chunkRequests.get('/api/uploads/' + record.id + '/chunks/' + index), index === 3 ? 2 : 1, `chunk ${index} sends only missing data`);
  assert.equal((await api('/api/uploads/' + record.id)).upload.state, 'complete'); assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('gallery-upload-resume:')).length), 0); assert.equal(await page.locator('#upload-resume-controls').isHidden(), true); assert.equal(await page.locator('.upload-file-preview').count(), 0); await page.locator('.upload-result-codes').scrollIntoViewIfNeeded(); await screenshot('chunk-complete-mobile.png');
  // Changing privacy must cancel the old immutable job, not finish its public fields.
  abortNextThird = true; await page.goto(base + '/upload'); await queueFixture(fixturePath); await page.locator('#upload-title-input').fill('续传改为私密'); await page.locator('#upload-visibility').selectOption('public');
  await page.locator('#upload-submit').click(); await page.locator('#upload-form [data-error]').waitFor({ state: 'visible' }); await until(() => page.locator('#upload-submit').isEnabled(), 'second interrupted queue recovered');
  const prior = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('gallery-upload-resume:')).map(([, value]) => JSON.parse(value))); assert.equal(prior.length, 1); const oldPublicId = prior[0].id; assert.notEqual(oldPublicId, record.id); assert.deepEqual((await api('/api/uploads/' + oldPublicId)).upload.received, [1, 2]);
  await page.locator('#upload-visibility').selectOption('private'); await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
  const mine = (await api('/api/images?scope=mine')).items; assert.equal(mine.length, 2); const privateImage = mine.find((item) => item.title === '续传改为私密'); assert.equal(privateImage?.visibility, 'private');
  const allJobIds = [...new Set([...chunkRequests.keys()].map((path) => path.split('/')[3]))]; assert.equal(allJobIds.length, 3); const replacementId = allJobIds.find((id) => id !== record.id && id !== oldPublicId); assert.ok(replacementId);
  assert.equal(createRequests, 3); assert.equal(completeRequests, 2); assert.equal(thirdAttempts, 4);
  const deleteIndex = protocolEvents.indexOf('DELETE /api/uploads/' + oldPublicId); const restartIndex = protocolEvents.lastIndexOf('POST /api/uploads'); assert.ok(deleteIndex >= 0 && restartIndex > deleteIndex, 'old job deletion precedes a new immutable upload job');
  const oldStatus = await page.request.get(base + '/api/uploads/' + oldPublicId); assert.equal(oldStatus.status(), 404);
  for (let index = 1; index <= totalChunks; index++) assert.equal(chunkRequests.get('/api/uploads/' + replacementId + '/chunks/' + index), 1, 'privacy change restarts chunk ' + index);
  assert.equal(chunkRequests.has('/api/uploads/' + oldPublicId + '/chunks/4'), false); assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('gallery-upload-resume:')).length), 0);
  const guest = await browser.newContext(); for (const variant of ['original', 'thumb', 'medium']) { const denied = await guest.request.get(base + '/media/' + privateImage.id + '/' + variant); assert.equal(denied.status(), 404); } await guest.close(); await screenshot('chunk-private-complete-mobile.png');
  // A committed image must remain recoverable when only the completion
  // response is lost. New private fields must update that image, not duplicate it.
  dropNextComplete = true; await page.goto(base + '/upload'); await queueFixture(fixturePath); await page.locator('#upload-title-input').fill('完成响应丢失的公开图片'); await page.locator('#upload-visibility').selectOption('public'); await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('丢失响应');
  await page.locator('#upload-submit').click(); await page.locator('#upload-form [data-error]').waitFor({ state: 'visible' }); await until(() => page.locator('#upload-submit').isEnabled(), 'completion-response loss recovered UI');
  assert.ok(lostComplete?.image_id); const completeRecords = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('gallery-upload-resume:')).map(([, value]) => JSON.parse(value))); assert.equal(completeRecords.length, 1); assert.equal(completeRecords[0].id, lostComplete.job_id);
  assert.equal((await api('/api/uploads/' + lostComplete.job_id)).upload.state, 'complete'); const committed = (await api('/api/images/' + lostComplete.image_id)).image; assert.equal(committed.visibility, 'public'); assert.equal((await api('/api/images?scope=mine')).total, 3); assert.equal(createRequests, 4); assert.equal(completeRequests, 3);
  await page.locator('#upload-visibility').selectOption('private'); await page.locator('#upload-title-input').fill('丢失响应后恢复为私密'); await page.locator('#upload-form .metadata-tags-field input[name="tags"]').fill('恢复隐私');
  await page.locator('#upload-submit').click(); await page.locator('.upload-result-codes').waitFor();
  assert.equal(createRequests, 4, 'completed job recovery does not create another job'); assert.equal(completeRequests, 4, 'one idempotent completion recovers the same image'); assert.deepEqual(imagePatches, [lostComplete.image_id]); assert.equal(protocolEvents.includes('DELETE /api/uploads/' + lostComplete.job_id), false, 'completed proof is retained');
  for (let index = 1; index <= totalChunks; index++) assert.equal(chunkRequests.get('/api/uploads/' + lostComplete.job_id + '/chunks/' + index), 1, 'completed recovery does not resend chunk ' + index);
  const recovered = (await api('/api/images/' + lostComplete.image_id)).image; assert.equal(recovered.id, lostComplete.image_id); assert.equal(recovered.visibility, 'private'); assert.equal(recovered.title, '丢失响应后恢复为私密'); assert.deepEqual(recovered.tags.map((tag) => tag.name), ['恢复隐私']); assert.equal((await api('/api/images?scope=mine')).total, 3); assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('gallery-upload-resume:')).length), 0);
  const recoveredGuest = await browser.newContext(); for (const variant of ['original', 'thumb', 'medium']) { const denied = await recoveredGuest.request.get(base + '/media/' + lostComplete.image_id + '/' + variant); assert.equal(denied.status(), 404); } await recoveredGuest.close(); await screenshot('chunk-completed-response-recovered-mobile.png');
  assert.equal(expectedFailures.length, 3); assert.deepEqual(unexpectedFailures, []); assert.deepEqual(errors, []); assert.deepEqual(security, []); assert.deepEqual(httpErrors, []);
  const report = { ok: true, checks: ['third chunk fails once; upload queue and safe localStorage record survive; after page reload the same file/fields reuse the job, skip received chunks 1/2, finish one image and clear resume state', 'changing a failed public upload to private cancels the old job, retransmits under a new ID and denies guest original/thumbnail/medium access', 'a lost response after committed completion recovers the same job/image, applies changed private metadata without duplicate chunks or jobs, and denies all guest media variants'], fixture_bytes: fixture.length, chunks: totalChunks, create_requests: createRequests, complete_requests: completeRequests, protocol_events: protocolEvents, lost_completion: lostComplete, image_patches: imagePatches, chunk_requests: Object.fromEntries(chunkRequests), expected_network_failures: expectedFailures, measurements, errors, security, http_errors: httpErrors, unexpected_network_failures: unexpectedFailures, synthetic_data_only: true, storage_driver: 'forced local; no cloud write', external_network_requested: false, cleanup: 'owned PHP/browser processes and temporary PNG/database/chunk files removed in finally' };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) { try { await screenshot('failure.png'); } catch {} } const report = { ok: false, error: error.stack || String(error), create_requests: createRequests, complete_requests: completeRequests, protocol_events: protocolEvents, lost_completion: lostComplete, image_patches: imagePatches, chunk_requests: Object.fromEntries(chunkRequests), expected_network_failures: expectedFailures, measurements, errors, security, http_errors: httpErrors, unexpected_network_failures: unexpectedFailures }; await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'); console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  if (browser) await browser.close(); if (server && server.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise((resolve) => server.once('exit', resolve)), pause(2000)]); if (server.exitCode === null) server.kill('SIGKILL'); } await writeFile(join(output, 'php.log'), serverLog); await rm(scratch, { recursive: true, force: true });
}
