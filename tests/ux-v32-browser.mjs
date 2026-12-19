#!/usr/bin/env node
// Wave B Playwright browser E2E verification:
// 1. Pre-upload Canvas editor: add PNG -> .upload-edit-btn -> #image-editor-dialog -> 1:1 crop + rotate 90° + mosaic brush + undo -> save & upload
// 2. Lightbox Edit Copy: open image lightbox -> #viewer-edit-copy -> redact box + arrow -> save as new copy (201, inherits album/visibility/tags, original untouched)
// 3. Folder relative path auto-creates nested albums (旅行合集/海边/a.png & 旅行合集/山野/b.png)
// 4. Video custom poster picker button (#viewer-video-poster-btn) when /usr/bin/ffmpeg is available
// 5. 1440px / 390px Light & Dark zero horizontal overflow, 0 Page/Console/CSP/HTTP errors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const phpBin = process.env.PHP_BIN || 'php';

function isExecutable(file) {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}
function isReadableFile(file) {
  try { if (!statSync(file).isFile()) return false; accessSync(file, constants.R_OK); return true; } catch { return false; }
}
function resolvePlaywrightPath() {
  const explicit = process.env.PLAYWRIGHT_CORE_PATH;
  if (explicit) {
    if (isReadableFile(explicit)) return explicit;
    if (isReadableFile(join(explicit, 'index.mjs'))) return join(explicit, 'index.mjs');
  }
  for (const candidate of [
    join(root, 'node_modules/playwright-core/index.mjs'),
    '/opt/pagenest-performance/runtime/node_modules/playwright-core/index.mjs',
    '/usr/local/lib/node_modules/playwright-core/index.mjs',
  ]) {
    if (isReadableFile(candidate)) return candidate;
  }
  return createRequire(import.meta.url).resolve('playwright-core');
}
function findPlaywrightBrowser() {
  const explicit = process.env.BROWSER_BIN;
  if (explicit && isExecutable(explicit)) return explicit;
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache/ms-playwright'),
    join(homedir(), 'Library/Caches/ms-playwright'),
    '/root/.cache/ms-playwright',
  ].filter(Boolean);
  for (const cacheRoot of cacheRoots) {
    try {
      for (const entry of readdirSync(cacheRoot).sort().reverse()) {
        if (!entry.startsWith('chromium')) continue;
        for (const probe of [
          join(cacheRoot, entry, 'chrome-linux/headless_shell'),
          join(cacheRoot, entry, 'chrome-linux/chrome'),
          join(cacheRoot, entry, 'chrome-linux64/chrome'),
          join(cacheRoot, entry, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
          join(cacheRoot, entry, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        ]) {
          if (isExecutable(probe)) return probe;
        }
      }
    } catch {}
  }
  for (const c of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']) {
    if (isExecutable(c)) return c;
  }
  throw new Error('Chromium executable not found.');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, label, timeout = 16000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try { if (await fn()) return; } catch (error) { lastError = error; }
    await sleep(60);
  }
  throw new Error(`Timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}
async function freePort() {
  const server = createNetServer();
  await new Promise((res, rej) => server.listen(0, '127.0.0.1', res).once('error', rej));
  const { port } = server.address();
  await new Promise((res) => server.close(res));
  return port;
}

const scratch = await mkdtemp(join(tmpdir(), 'pg-uxv32-'));
const runtimeDir = join(scratch, 'runtime');
const assetsDir = join(scratch, 'assets');
await mkdir(assetsDir, { recursive: true });
let phpServer = null;
let browser = null;
let serverLog = '';
let currentStep = 'setup';
const checks = [];
const pageErrors = [];
const consoleErrors = [];
const cspErrors = [];
const httpErrors = [];

async function record(label, fn) {
  currentStep = label;
  console.log(`RUN: ${label}`);
  await fn();
  checks.push(label);
}
function attachObservers(target) {
  target.on('pageerror', (err) => pageErrors.push({ step: currentStep, message: err.message }));
  target.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Refused to load|Refused to execute|Refused to apply|CSP/i.test(text)) cspErrors.push({ step: currentStep, message: text });
    else if (msg.type() === 'error') consoleErrors.push({ step: currentStep, message: text });
  });
  target.on('response', (res) => {
    if (res.status() >= 400) httpErrors.push({ step: currentStep, status: res.status(), path: new URL(res.url()).pathname });
  });
}
async function settled(page, selector) {
  if (selector) await page.locator(selector).first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => {
    const imgs = [...document.images].filter((img) => {
      if (img.closest('.image-failed')) return false;
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && !img.hidden;
    });
    return imgs.every((img) => img.complete && img.naturalWidth > 0);
  }, {}, { timeout: 25000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}
async function assertNoOverflow(page, label) {
  const box = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  assert.ok(box.scrollWidth <= box.width, `${label}: overflow ${box.scrollWidth} > ${box.width}`);
}
async function checkEditorThemes(page, label) {
  for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((next) => {
        localStorage.setItem('gallery-theme', next);
        document.documentElement.dataset.theme = next;
      }, theme);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await assertNoOverflow(page, `${label} ${vp.width} ${theme}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => {
    localStorage.setItem('gallery-theme', 'light');
    document.documentElement.dataset.theme = 'light';
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}
async function dragOnCanvas(page, dxStart = 0.25, dyStart = 0.25, dxEnd = 0.72, dyEnd = 0.68) {
  const box = await page.locator('#image-editor-canvas').boundingBox();
  assert.ok(box && box.width > 40 && box.height > 40, 'Canvas bounding box ready');
  const sx = box.x + box.width * dxStart;
  const sy = box.y + box.height * dyStart;
  const ex = box.x + box.width * dxEnd;
  const ey = box.y + box.height * dyEnd;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move((sx + ex) / 2, (sy + ey) / 2, { steps: 6 });
  await page.mouse.move(ex, ey, { steps: 6 });
  await page.mouse.up();
}

try {
  const playwrightPath = resolvePlaywrightPath();
  const browserBin = findPlaywrightBrowser();
  const { chromium } = await import(pathToFileURL(playwrightPath).href);

  execFileSync(phpBin, [join(root, 'tests/ux12-fixture.php'), `--root=${root}`, `--runtime=${runtimeDir}`, '--images=120'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const fixtureMeta = JSON.parse(execFileSync(phpBin, ['-r', 'readfile($argv[1]);', join(runtimeDir, 'fixture.json')], { encoding: 'utf8' }));

  const samplePng = join(assetsDir, 'sample-editor.png');
  execFileSync(phpBin, [
    '-r',
    '$im=imagecreatetruecolor(600,400);'
    + 'imagefill($im,0,0,imagecolorallocate($im,48,96,74));'
    + 'imagefilledrectangle($im,60,40,300,320,imagecolorallocate($im,202,132,68));'
    + 'imagefilledellipse($im,460,210,160,160,imagecolorallocate($im,236,222,192));'
    + 'imagepng($im,$argv[1]);imagedestroy($im);',
    samplePng,
  ]);

  const hasFfmpeg = existsSync('/usr/bin/ffmpeg') && isExecutable('/usr/bin/ffmpeg') && isExecutable('/usr/bin/ffprobe');
  const webmPath = join(assetsDir, 'red-blue.webm');
  if (hasFfmpeg) {
    execFileSync('/usr/bin/ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=1',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10:d=1',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map', '[v]', '-an', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '4',
      '-b:v', '220k', '-pix_fmt', 'yuv420p', '-y', webmPath,
    ]);
  }

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  phpServer = spawn(
    phpBin,
    ['-d', 'upload_max_filesize=20M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
    { cwd: root, env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0', APP_HOME_MODE: 'split' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  phpServer.stdout.on('data', (c) => { serverLog += c; });
  phpServer.stderr.on('data', (c) => { serverLog += c; });
  await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

  browser = await chromium.launch({ executablePath: browserBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  attachObservers(page);

  await record('Login as ux12_viewer', async () => {
    await page.goto(`${base}/login`);
    await settled(page, '#auth-form');
    await page.locator('#auth-username').fill(fixtureMeta.username);
    await page.locator('#auth-password').fill(fixtureMeta.password);
    await page.locator('#auth-submit').click();
    await waitUntil(() => new URL(page.url()).pathname !== '/login', 'login redirect');
    await settled(page, '.image-card');
  });

  await record('Pre-upload Canvas editor: 1:1 crop + rotate 90° + mosaic brush + undo + responsive themes + upload', async () => {
    await page.locator('#top-upload').click();
    await settled(page, '#upload-dialog[open] #upload-files');
    await page.locator('#upload-files').setInputFiles([samplePng]);
    await settled(page, '#upload-list .upload-edit-btn');

    await page.locator('#upload-list .upload-edit-btn').first().click();
    await page.locator('#image-editor-dialog[open] #image-editor-canvas').waitFor({ timeout: 10000 });
    await waitUntil(async () => !(await page.locator('#image-editor-save').isDisabled()), 'editor image loaded');

    // Check 1440 & 390 Light/Dark overflow inside editor dialog
    await checkEditorThemes(page, 'image-editor-dialog');

    // 1:1 aspect preset -> rotate 90° -> mosaic brush -> undo -> redo enabled -> save
    await page.locator('#image-editor-dialog [data-aspect="1:1"]').click();
    await page.locator('#image-editor-rotate-right').click();
    await page.locator('#image-editor-dialog [data-tool="mosaic"]').click();
    await dragOnCanvas(page, 0.25, 0.25, 0.72, 0.72);
    await waitUntil(async () => !(await page.locator('#image-editor-undo').isDisabled()), 'undo enabled after mosaic');
    await page.locator('#image-editor-undo').click();
    await waitUntil(async () => !(await page.locator('#image-editor-redo').isDisabled()), 'redo enabled after undo');

    await page.locator('#image-editor-save').click();
    await waitUntil(async () => (await page.locator('#image-editor-dialog[open]').count()) === 0, 'editor closed after save');
    await waitUntil(() => page.locator('#upload-submit').isEnabled(), 'upload submit enabled after replace');

    const upPromise = page.waitForResponse((res) => res.url().endsWith('/api/images') && res.request().method() === 'POST');
    await page.locator('#upload-submit').click();
    const upRes = await upPromise;
    assert.equal(upRes.status(), 201, `Expected 201 upload status, got ${upRes.status()}`);
    const upJson = await upRes.json();
    const uploaded = upJson.items[0];
    assert.equal(uploaded.width, uploaded.height, `Expected 1:1 cropped image, got ${uploaded.width}x${uploaded.height}`);
    await page.locator('#upload-batch-copy-bar').waitFor({ timeout: 15000 });
    await page.locator('#upload-dialog .close-button').click();
    await waitUntil(async () => (await page.locator('#upload-dialog[open]').count()) === 0, 'upload dialog closed');
  });

  await record('Lightbox Edit Copy: redact box + arrow -> save as new copy preserving album/visibility/tags', async () => {
    const srcImage = await page.evaluate(async (albumId) => {
      const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 420;
      const g = c.getContext('2d');
      g.fillStyle = '#335947';
      g.fillRect(0, 0, 640, 420);
      g.fillStyle = '#e7d9b9';
      g.fillRect(80, 60, 260, 220);
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      const fd = new FormData();
      fd.append('files[]', new File([blob], 'waveb-origin.png', { type: 'image/png' }));
      fd.append('title', 'Wave B Source');
      fd.append('album_id', albumId);
      fd.append('visibility', 'unlisted');
      fd.append('tags[]', 'waveb-src');
      fd.append('deduplicate', 'false');
      const res = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': session.csrf }, body: fd }).then((r) => r.json());
      return res.items[0];
    }, fixtureMeta.primary_album_id);
    assert.ok(srcImage && srcImage.id, 'Source image uploaded');

    await page.goto(`${base}/image/${srcImage.id}`);
    await settled(page, '#viewer-edit-copy');
    await page.locator('#viewer-edit-copy').click();
    await page.locator('#image-editor-dialog[open] #image-editor-canvas').waitFor({ timeout: 10000 });
    await waitUntil(async () => !(await page.locator('#image-editor-save').isDisabled()), 'edit copy image loaded');

    await page.locator('#image-editor-dialog [data-tool="redact"]').click();
    await dragOnCanvas(page, 0.18, 0.2, 0.48, 0.45);
    await page.locator('#image-editor-dialog [data-tool="arrow"]').click();
    await dragOnCanvas(page, 0.72, 0.74, 0.44, 0.42);

    const copyPromise = page.waitForResponse((res) => res.url().endsWith('/api/images') && res.request().method() === 'POST');
    await page.locator('#image-editor-save').click();
    const copyRes = await copyPromise;
    assert.equal(copyRes.status(), 201, `Expected 201 copy upload, got ${copyRes.status()}`);
    const copyJson = await copyRes.json();
    const copyItem = copyJson.items[0];
    assert.notEqual(copyItem.id, srcImage.id, 'Copy must be a new image row');
    assert.equal(copyItem.album_id, fixtureMeta.primary_album_id, 'Copy inherits album_id');
    assert.equal(copyItem.visibility, 'unlisted', 'Copy inherits visibility');
    assert.match(copyItem.title, /\(已编辑\)|\(Edited\)/, `Unexpected copy title: ${copyItem.title}`);
    assert.ok((copyItem.tags || []).some((tg) => tg.name === 'waveb-src'), 'Copy inherits tags');

    // Verify original row is completely untouched
    const verifyOrig = await page.evaluate(async (id) => {
      const res = await fetch(`/api/images/${id}`, { credentials: 'same-origin' }).then((r) => r.json());
      return res.image;
    }, srcImage.id);
    assert.equal(verifyOrig.title, 'Wave B Source');
    assert.equal(verifyOrig.size, srcImage.size);
    assert.equal(verifyOrig.width, srcImage.width);
    assert.equal(verifyOrig.height, srcImage.height);
  });

  await record('Folder relative path auto-creates nested albums', async () => {
    await page.goto(`${base}/upload`);
    await settled(page, '#upload-dialog[open] #upload-folder-input');
    await checkEditorThemes(page, 'upload-page-panel');

    await page.evaluate(async () => {
      const makeFile = (relPath, color) => new Promise((resolve) => {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 180;
        const g = c.getContext('2d');
        g.fillStyle = color;
        g.fillRect(0, 0, 240, 180);
        c.toBlob((blob) => {
          const name = relPath.split('/').pop();
          const f = new File([blob], name, { type: 'image/png', lastModified: Date.now() });
          Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true });
          resolve(f);
        }, 'image/png');
      });
      const files = [
        await makeFile('旅行合集/海边/a.png', '#2f6f5e'),
        await makeFile('旅行合集/山野/b.png', '#8c6a43'),
      ];
      const input = document.getElementById('upload-folder-input');
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitUntil(async () => (await page.locator('#upload-list .upload-folder-path').count()) === 2, 'folder path badges shown');
    assert.equal(await page.locator('#upload-folder-albums').isChecked(), true, 'Auto-create folder albums should default checked');
    const pathsText = await page.locator('#upload-list .upload-folder-path').allInnerTexts();
    assert.ok(pathsText.some((txt) => txt.includes('旅行合集') && txt.includes('海边')), JSON.stringify(pathsText));
    assert.ok(pathsText.some((txt) => txt.includes('旅行合集') && txt.includes('山野')), JSON.stringify(pathsText));

    await waitUntil(() => page.locator('#upload-submit').isEnabled(), 'folder upload submit ready');
    await page.locator('#upload-submit').click();
    await page.locator('#upload-batch-copy-bar').waitFor({ timeout: 25000 });

    const verify = await page.evaluate(async () => {
      const albums = (await fetch('/api/albums?scope=mine', { credentials: 'same-origin' }).then((r) => r.json())).items;
      const images = (await fetch('/api/images?scope=mine', { credentials: 'same-origin' }).then((r) => r.json())).items;
      return { albums, images };
    });
    const rootAlb = verify.albums.find((a) => a.title === '旅行合集' && !a.parent_id);
    assert.ok(rootAlb, 'Parent album 旅行合集 created');
    const beachAlb = verify.albums.find((a) => a.title === '海边' && a.parent_id === rootAlb.id);
    const mountainAlb = verify.albums.find((a) => a.title === '山野' && a.parent_id === rootAlb.id);
    assert.ok(beachAlb && mountainAlb, 'Nested child albums created under 旅行合集');
    const imgA = verify.images.find((im) => im.filename === 'a.png');
    const imgB = verify.images.find((im) => im.filename === 'b.png');
    assert.equal(imgA?.album_id, beachAlb.id, 'a.png placed in 旅行合集/海边');
    assert.equal(imgB?.album_id, mountainAlb.id, 'b.png placed in 旅行合集/山野');
  });

  if (hasFfmpeg) {
    await record('Video lightbox custom poster button updates poster frame', async () => {
      const webmBytes = await readFile(webmPath);
      const vidJson = await page.evaluate(async (b64) => {
        const session = await fetch('/api/session', { credentials: 'same-origin' }).then((r) => r.json());
        const bin = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const fd = new FormData();
        fd.append('files[]', new File([bin], 'waveb-clip.webm', { type: 'video/webm' }));
        fd.append('title', 'Wave B Video');
        fd.append('visibility', 'private');
        const res = await fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': session.csrf }, body: fd }).then((r) => r.json());
        return res.items[0];
      }, webmBytes.toString('base64'));
      assert.ok(vidJson && vidJson.id, 'WebM video uploaded');

      await page.goto(`${base}/image/${vidJson.id}`);
      await page.locator('#viewer-video-poster-btn').waitFor({ timeout: 15000 });
      await page.evaluate(async () => {
        const video = document.querySelector('video.video-media');
        if (!video) return;
        await new Promise((resolve) => {
          if (video.readyState >= 1) return resolve();
          const timer = setTimeout(resolve, 5000);
          video.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 4000);
          video.addEventListener('seeked', () => { clearTimeout(timer); resolve(); }, { once: true });
          try { video.currentTime = 1.4; } catch { clearTimeout(timer); resolve(); }
        });
      });

      const posterPromise = page.waitForResponse((res) => res.url().includes(`/api/images/${vidJson.id}/video-poster`) && res.request().method() === 'POST');
      await page.locator('#viewer-video-poster-btn').click();
      const posterRes = await posterPromise;
      assert.equal(posterRes.status(), 200, `Expected 200 video-poster response, got ${posterRes.status()}`);
      await waitUntil(async () => {
        const posterAttr = await page.locator('video.video-media').getAttribute('poster');
        return Boolean(posterAttr && posterAttr.includes('?v='));
      }, 'video poster attribute cache-busted');
    });
  }

  assert.equal(pageErrors.length, 0, `pageErrors: ${JSON.stringify(pageErrors)}`);
  assert.equal(consoleErrors.length, 0, `consoleErrors: ${JSON.stringify(consoleErrors)}`);
  assert.equal(cspErrors.length, 0, `cspErrors: ${JSON.stringify(cspErrors)}`);
  assert.equal(httpErrors.length, 0, `httpErrors: ${JSON.stringify(httpErrors)}`);

  console.log(JSON.stringify({ ok: true, checks, hasFfmpeg, pageErrors: 0, consoleErrors: 0, cspErrors: 0, httpErrors: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, step: currentStep, message: error.message, pageErrors, consoleErrors, cspErrors, httpErrors, serverLogTail: serverLog.slice(-2000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
