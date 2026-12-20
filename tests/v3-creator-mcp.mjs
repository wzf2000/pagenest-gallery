#!/usr/bin/env node
// Integration & unit verification for PageNest Gallery v3 Phase 4:
// 1) Pure-JS validation of PWA manifest/SW rules, upload compression helpers, and all 6 writing tool config generators
// 2) Live HTTP checks for /manifest.webmanifest, /sw.js, /api/session & /api/features media_capabilities, and HEIC default-OFF rejection
// 3) Real end-to-end tests of integrations/mcp-cli/pagenest-cli.mjs and STDIO JSON-RPC 2.0 integrations/mcp-cli/pagenest-mcp.mjs (NDJSON + Content-Length).
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import { resolveConfig } from '../integrations/mcp-cli/pagenest-client.mjs';

import {
  TOOL_CONFIG_TARGETS,
  generateToolConfig,
} from '../public/assets/ui/tool-configs-ui.js';
import {
  availableCompressFormats,
  buildCompressedFilename,
  computeTargetDimensions,
  formatCompressionSummary,
  isHeicFile,
  shouldSkipCompression,
} from '../public/assets/ui/upload-compress.js';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const phpBin = process.env.PHP_BIN || 'php';

const checks = [];
function pass(label) {
  checks.push(label);
  console.log(`PASS: ${label}`);
}

async function freePort() {
  const srv = createServer();
  await new Promise((res, rej) => srv.listen(0, '127.0.0.1', res).once('error', rej));
  const { port } = srv.address();
  await new Promise((res) => srv.close(res));
  return port;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`Timeout waiting for ${label}`);
}

class HttpSessionClient {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = '';
  }

  _cookieHeader() {
    if (!this.cookies.size) return '';
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _saveCookies(headers) {
    const setCookies = typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const raw of setCookies) {
      const pair = String(raw).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  async request(method, path, body = null, extraHeaders = {}) {
    const headers = { Accept: 'application/json', ...extraHeaders };
    const cookie = this._cookieHeader();
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET' && method !== 'HEAD' && this.csrf) {
      headers['X-CSRF-Token'] = this.csrf;
    }
    const init = { method, headers, redirect: 'manual' };
    if (body !== null) {
      if (body instanceof FormData) {
        init.body = body;
      } else {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
    }
    const res = await fetch(`${this.base}${path}`, init);
    this._saveCookies(res.headers);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }

  async session() {
    const res = await this.request('GET', '/api/session');
    assert.equal(res.status, 200);
    assert.ok(typeof res.json?.csrf === 'string' && res.json.csrf.length > 0);
    this.csrf = res.json.csrf;
    return res.json;
  }
}

async function runMcpSession(env, messages, { framing = 'ndjson' } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(root, 'integrations/mcp-cli/pagenest-mcp.mjs')], {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = Buffer.alloc(0);
    let stderrText = '';
    const responses = [];
    const expectedResponses = messages.filter((m) => Object.hasOwn(m, 'id') && m.id !== null && m.id !== undefined).length;
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) child.kill('SIGTERM');
      if (err) rejectPromise(err);
      else resolvePromise({ responses, stderrText });
    };

    const timer = setTimeout(() => {
      finish(new Error(`MCP session timed out waiting for ${expectedResponses} responses; got ${responses.length}. stderr=${stderrText}`));
    }, 15000);

    function drainStdout() {
      while (stdoutBuf.length > 0) {
        if (framing === 'content-length') {
          const sep = stdoutBuf.indexOf('\r\n\r\n');
          if (sep === -1) break;
          const head = stdoutBuf.subarray(0, sep).toString('ascii');
          const m = /content-length\s*:\s*(\d+)/i.exec(head);
          assert.ok(m, `Missing Content-Length in MCP output: ${head}`);
          const len = Number(m[1]);
          const start = sep + 4;
          if (stdoutBuf.length < start + len) break;
          const body = stdoutBuf.subarray(start, start + len).toString('utf8');
          stdoutBuf = stdoutBuf.subarray(start + len);
          responses.push(JSON.parse(body));
        } else {
          const nl = stdoutBuf.indexOf(0x0a);
          if (nl === -1) break;
          const line = stdoutBuf.subarray(0, nl).toString('utf8').trim();
          stdoutBuf = stdoutBuf.subarray(nl + 1);
          if (line) responses.push(JSON.parse(line));
        }
      }
      if (responses.length >= expectedResponses) {
        finish(null);
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      drainStdout();
    });
    child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8'); });
    child.on('error', finish);
    child.on('exit', (code) => {
      if (!settled) {
        drainStdout();
        if (!settled) {
          finish(new Error(`MCP server exited prematurely (${code}); responses=${responses.length}/${expectedResponses}; stderr=${stderrText}`));
        }
      }
    });

    for (const msg of messages) {
      const json = JSON.stringify(msg);
      if (framing === 'content-length') {
        const len = Buffer.byteLength(json, 'utf8');
        child.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`);
      } else {
        child.stdin.write(`${json}\n`);
      }
    }
    child.stdin.end();
  });
}

async function runPureUnitTests() {
  // 1. PWA Manifest & SW static isolation checks
  const manifest = JSON.parse(await readFile(join(root, 'public/manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'PageNest Gallery');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.share_target?.action, '/upload');
  assert.equal(manifest.share_target?.method, 'POST');
  assert.equal(manifest.share_target?.enctype, 'multipart/form-data');
  const fileParams = manifest.share_target?.params?.files || [];
  assert.ok(fileParams.some((f) => Array.isArray(f.accept) && f.accept.includes('image/*') && f.accept.includes('video/*')));

  const swSource = await readFile(join(root, 'public/sw.js'), 'utf8');
  for (const denied of ['/api/', '/media/', '/s/', '/profile-media/']) {
    assert.ok(swSource.includes(denied), `sw.js must explicitly exclude ${denied}`);
  }
  assert.ok(swSource.includes('no-store') && swSource.includes('private'), 'sw.js must refuse storing private/no-store responses');
  assert.ok(
    swSource.includes('Response.redirect') && swSource.includes('/upload?shared=1') && swSource.includes('303'),
    'sw.js must redirect POST /upload share target via 303',
  );
  assert.ok(
    swSource.includes('/assets/releases/') || swSource.includes('\\/assets\\/releases\\/'),
    'sw.js must restrict runtime caching to immutable releases',
  );

  // Evaluate sw.js fetch handler in an isolated VM to verify strict runtime isolation.
  const cacheStore = new Map();
  const mockCaches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async addAll() {},
        async keys() { return [...bucket.keys()].map((k) => new Request(k)); },
        async match(req) { return bucket.get(typeof req === 'string' ? req : req.url) || undefined; },
        async put(req, res) { bucket.set(typeof req === 'string' ? req : req.url, res); },
        async delete(req) { return bucket.delete(typeof req === 'string' ? req : req.url); },
      };
    },
    async keys() { return [...cacheStore.keys()]; },
    async delete(name) { return cacheStore.delete(name); },
  };
  const swListeners = {};
  let nextFetchResponse = null;
  const swSandbox = {
    self: {
      location: { origin: 'https://gallery.example.org' },
      addEventListener(type, fn) { swListeners[type] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: mockCaches,
    fetch: async () => nextFetchResponse,
    URL,
    Request,
    Response,
    File,
    FormData,
    Blob,
  };
  vm.runInNewContext(swSource, swSandbox);
  assert.equal(typeof swListeners.fetch, 'function', 'sw.js must register a fetch handler');

  const dispatchSwFetch = (request) => {
    let intercepted = null;
    swListeners.fetch({
      request,
      respondWith(promise) { intercepted = promise; },
    });
    return intercepted;
  };

  for (const neverPath of ['/api/session', '/media/img123/original', '/s/sharetok', '/profile-media/abc', '/brand-assets/logo.png']) {
    const req = new Request(`https://gallery.example.org${neverPath}`, { method: 'GET' });
    assert.equal(dispatchSwFetch(req), null, `sw.js must never intercept ${neverPath}`);
  }
  assert.equal(
    dispatchSwFetch({ url: 'https://gallery.example.org/upload', method: 'GET', mode: 'navigate', destination: 'document' }),
    null,
    'sw.js must never intercept document navigations',
  );

  // Immutable release asset: caches safe 200 basic response, refuses no-store / private / Set-Cookie
  const relUrl = `https://gallery.example.org/assets/releases/${'a'.repeat(64)}/app.js`;
  nextFetchResponse = {
    ok: true,
    type: 'basic',
    headers: new Headers({ 'Cache-Control': 'no-store' }),
    clone() { return this; },
  };
  await dispatchSwFetch(new Request(relUrl, { method: 'GET' }));
  assert.equal((await mockCaches.open('pagenest-static-v1')).match ? Boolean(cacheStore.get('pagenest-static-v1')?.has(relUrl)) : false, false, 'sw.js must refuse no-store cache');

  nextFetchResponse = {
    ok: true,
    type: 'basic',
    headers: new Headers({ 'Cache-Control': 'public, max-age=31536000, immutable' }),
    clone() { return { ok: true, cloned: true }; },
  };
  await dispatchSwFetch(new Request(relUrl, { method: 'GET' }));
  assert.equal(cacheStore.get('pagenest-static-v1')?.has(relUrl), true, 'sw.js should cache safe immutable release asset');

  // Web Share Target POST /upload -> CacheStorage + 303 /upload?shared=1
  const shareFd = new FormData();
  shareFd.append('files', new File([Uint8Array.from([1, 2, 3, 4])], 'shared-photo.png', { type: 'image/png' }));
  shareFd.append('title', 'Shared Shot');
  const shareRes = await dispatchSwFetch({
    url: 'https://gallery.example.org/upload',
    method: 'POST',
    formData: async () => shareFd,
  });
  assert.equal(shareRes.status, 303);
  assert.ok((shareRes.headers.get('location') || '').endsWith('/upload?shared=1'));
  const shareBucket = cacheStore.get('pagenest-share-target-v1');
  assert.ok(shareBucket && shareBucket.has('https://gallery.example.org/__pagenest_share_target_meta__'));
  assert.ok(shareBucket.has('https://gallery.example.org/__pagenest_share_target_file__/0'));
  pass('PWA manifest.webmanifest & sw.js security isolation assertions');

  // 2. Writing tool config generators pure-JS unit tests
  assert.deepEqual(
    TOOL_CONFIG_TARGETS.map((t) => t.id),
    ['picgo', 'typora', 'obsidian', 'upic', 'raycast', 'sharex'],
  );
  const sampleAlbum = 'a'.repeat(20);
  const sampleToken = 'gw_test_token_1234567890abcdef';
  const sampleOrigin = 'https://gallery.example.org';

  for (const target of TOOL_CONFIG_TARGETS) {
    const out = generateToolConfig(target.id, {
      origin: `${sampleOrigin}/ignored-path`,
      token: sampleToken,
      albumId: sampleAlbum,
      siteName: 'Test Gallery',
    });
    assert.equal(out.origin, sampleOrigin);
    assert.ok(out.content.includes(sampleOrigin), `${target.id} missing origin`);
    assert.ok(out.content.includes(sampleToken), `${target.id} missing token`);
    assert.ok(out.content.includes(sampleAlbum), `${target.id} missing albumId`);
    if (['picgo', 'obsidian', 'upic', 'sharex'].includes(target.id)) {
      const parsed = JSON.parse(out.content);
      assert.ok(parsed && typeof parsed === 'object');
    }
    const placeholderOut = generateToolConfig(target.id, { origin: sampleOrigin });
    assert.ok(placeholderOut.content.includes('<YOUR_API_TOKEN>'), `${target.id} missing placeholder fallback`);
  }
  pass('Pure-JS writing tool config generators (PicGo, Typora, Obsidian, uPic, Raycast, ShareX)');

  // 3. Upload compression pure helpers unit tests
  assert.equal(shouldSkipCompression({ name: 'anim.gif', type: 'image/gif' }).skip, true);
  assert.equal(shouldSkipCompression({ name: 'vec.svg', type: 'image/svg+xml' }).skip, true);
  assert.equal(shouldSkipCompression({ name: 'clip.mp4', type: 'video/mp4' }).skip, true);
  assert.equal(shouldSkipCompression({ name: 'pic.png', type: 'image/png' }).skip, false);
  assert.equal(isHeicFile({ name: 'IMG_1024.HEIC', type: '' }), true);
  assert.equal(isHeicFile({ name: 'shot.heif', type: 'image/heif' }), true);
  assert.deepEqual(computeTargetDimensions(3000, 2000, 1920), { width: 1920, height: 1280, resized: true });
  assert.deepEqual(computeTargetDimensions(1200, 800, 1920), { width: 1200, height: 800, resized: false });
  assert.equal(buildCompressedFilename('photo.png', 'image/webp'), 'photo.webp');
  assert.equal(
    formatCompressionSummary(
      { status: 'compressed', originalSize: 1258291, processedSize: 245760, targetWidth: 1920, targetHeight: 1280 },
      (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`),
    ),
    '1.2 MB → 240 KB (-80%)',
  );
  const prodFormats = availableCompressFormats({ webp: true, avif: false }, { webp: true, avif: true }).map((f) => f.id);
  assert.deepEqual(prodFormats, ['original', 'webp'], 'Must NOT expose AVIF when server GD lacks AVIF');
  const avifFormats = availableCompressFormats({ webp: true, avif: true }, { webp: true, avif: true }).map((f) => f.id);
  assert.deepEqual(avifFormats, ['original', 'webp', 'avif']);
  pass('Pure-JS upload compression & capability gating helpers');

  // 4. Locale synchronization check (en.json / zh-CN.json / site-routes-ui.js)
  const enLocale = JSON.parse(await readFile(join(root, 'public/assets/locales/en.json'), 'utf8'));
  const zhLocale = JSON.parse(await readFile(join(root, 'public/assets/locales/zh-CN.json'), 'utf8'));
  assert.equal(Object.keys(enLocale).length, Object.keys(zhLocale).length);
  for (const key of Object.keys(enLocale)) {
    assert.equal(zhLocale[key], key, `zh-CN.json key mismatch for "${key}"`);
  }
  pass('Locale JSON symmetry check');

  // 5. Offline CLI config precedence, help output, and MCP handshake/tools-list (NDJSON + Content-Length)
  const unitScratch = await mkdtemp(join(tmpdir(), 'pg-v3-p4-unit-'));
  try {
    const cfgPath = join(unitScratch, 'config.json');
    await writeFile(cfgPath, JSON.stringify({ url: 'https://from-file.example/', token: 'gw_file' }), 'utf8');
    const cfgFromFile = await resolveConfig({ configPath: cfgPath }, {});
    assert.deepEqual(cfgFromFile, { url: 'https://from-file.example', token: 'gw_file' });
    const cfgFromEnv = await resolveConfig(
      { configPath: cfgPath },
      { PAGENEST_URL: 'https://from-env.example/sub', PAGENEST_TOKEN: 'gw_env' },
    );
    assert.deepEqual(cfgFromEnv, { url: 'https://from-env.example', token: 'gw_env' });
    const cfgFromFlags = await resolveConfig(
      { configPath: cfgPath, url: 'https://from-flag.example', token: 'gw_flag' },
      { PAGENEST_URL: 'https://from-env.example', PAGENEST_TOKEN: 'gw_env' },
    );
    assert.deepEqual(cfgFromFlags, { url: 'https://from-flag.example', token: 'gw_flag' });

    const helpRes = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), '--help'],
      { cwd: root },
    );
    assert.ok(helpRes.stdout.includes('PageNest Gallery CLI'));
    for (const cmdText of ['get <id>', 'update <id>', 'delete <id>', 'albums create', 'share create', 'ai analyze']) {
      assert.ok(helpRes.stdout.includes(cmdText), `CLI help missing "${cmdText}"`);
    }

    const expectedTools = [
      'upload_image',
      'search_images',
      'get_image',
      'update_image',
      'delete_image',
      'list_albums',
      'create_album',
      'create_share_link',
      'trigger_ai_analyze',
    ];
    for (const framing of ['ndjson', 'content-length']) {
      const mcpUnit = await runMcpSession({}, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      ], { framing });
      assert.equal(mcpUnit.responses.length, 3);
      assert.equal(mcpUnit.responses[0].result.serverInfo.name, 'pagenest-gallery-mcp');
      assert.equal(mcpUnit.responses[0].result.serverInfo.version, '3.4.0');
      assert.deepEqual(mcpUnit.responses[1].result, {});
      assert.deepEqual(
        mcpUnit.responses[2].result.tools.map((t) => t.name),
        expectedTools,
      );
    }
    pass('Zero-dep CLI config precedence & 9-tool MCP STDIO handshake/tools-list (NDJSON + Content-Length)');
  } finally {
    await rm(unitScratch, { recursive: true, force: true });
  }
}

async function runLiveServerTests() {
  const scratch = await mkdtemp(join(tmpdir(), 'pg-v3-phase4-ci-'));
  const runtimeDir = join(scratch, 'var');
  const homeDir = join(scratch, 'home');
  await mkdir(runtimeDir, { recursive: true });
  await mkdir(join(homeDir, '.config/pagenest'), { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let phpServer = null;
  let serverLog = '';

  try {
    const phpCaps = JSON.parse(execFileSync(phpBin, [
      '-r',
      '$gd = function_exists("gd_info") ? gd_info() : []; echo json_encode(["webp" => function_exists("imagewebp") && !empty($gd["WebP Support"]), "avif" => function_exists("imageavif") && !empty($gd["AVIF Support"])]);',
    ], { encoding: 'utf8' }));

    phpServer = spawn(
      phpBin,
      ['-d', 'upload_max_filesize=10M', '-d', 'post_max_size=110M', '-S', `127.0.0.1:${port}`, '-t', 'public', 'public/router.php'],
      {
        cwd: root,
        env: { ...process.env, APP_VAR_DIR: runtimeDir, APP_BASE_URL: base, APP_SITE_PRIVATE: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    phpServer.stdout.on('data', (c) => { serverLog += c; });
    phpServer.stderr.on('data', (c) => { serverLog += c; });
    await waitUntil(async () => (await fetch(`${base}/api/health`)).ok, 'PHP server health');

    // 1. PWA endpoints over HTTP
    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /application\/manifest\+json/i);
    const manifestBody = await manifestRes.json();
    assert.equal(manifestBody.share_target?.action, '/upload');

    const swRes = await fetch(`${base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('content-type') || '', /application\/javascript/i);
    assert.match(swRes.headers.get('cache-control') || '', /no-cache/i);
    assert.equal(swRes.headers.get('set-cookie'), null, '/sw.js must not open an app session');
    pass('HTTP /manifest.webmanifest & /sw.js headers + zero session cookie');

    // 2. Dynamic media_capabilities on /api/session and /api/features
    const client = new HttpSessionClient(base);
    const sessionData = await client.session();
    assert.deepEqual(sessionData.media_capabilities, {
      webp: phpCaps.webp,
      avif: phpCaps.avif,
      heic_server_transcode: false,
    });
    const featRes = await client.request('GET', '/api/features');
    assert.equal(featRes.status, 200);
    assert.deepEqual(featRes.json.media_capabilities, sessionData.media_capabilities);
    assert.equal(featRes.json.features.heic_server_transcode, false);
    pass('/api/session & /api/features dynamic media_capabilities probe (heic_server_transcode default false)');

    // 3. Register user + verify HEIC default-OFF friendly 415 rejection
    const reg = await client.request('POST', '/api/auth/register', {
      username: 'p4_creator',
      email: 'p4_creator@example.invalid',
      password: 'CreatorPhase4Password!',
    });
    assert.equal(reg.status, 201, reg.text);
    await client.session();

    const fakeHeic = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex');
    const heicForm = new FormData();
    heicForm.set('visibility', 'public');
    heicForm.append('files[]', new Blob([fakeHeic], { type: 'image/heic' }), 'sample.heic');
    const heicUpload = await client.request('POST', '/api/images', heicForm);
    assert.equal(heicUpload.status, 415, heicUpload.text);
    assert.match(heicUpload.json?.error?.message || '', /Safari|WebP|JPEG/i);
    pass('HEIC upload cleanly returns 415 guidance when heic_server_transcode is disabled');

    // 4. Create Album & Scoped API Token
    const albRes = await client.request('POST', '/api/albums', {
      title: 'Phase4 CLI Album',
      visibility: 'public',
    });
    assert.equal(albRes.status, 201, albRes.text);
    const albumId = albRes.json.album.id;

    const keyRes = await client.request('POST', '/api/keys', {
      name: 'phase4-cli-mcp-token',
      scopes: ['upload', 'read', 'manage'],
    });
    assert.equal(keyRes.status, 201, keyRes.text);
    const token = keyRes.json.key;
    assert.ok(token.startsWith('gw_'));

    // Generate synthetic PNG fixture via PHP GD
    const samplePngPath = join(scratch, 'cli-sample.png');
    execFileSync(phpBin, [
      '-r',
      '$im = imagecreatetruecolor(120, 80); imagefill($im, 0, 0, imagecolorallocate($im, 53, 88, 72)); imagepng($im, $argv[1]); imagedestroy($im);',
      samplePngPath,
    ]);

    // 5. CLI E2E: config file fallback + flags + all subcommands
    await writeFile(
      join(homeDir, '.config/pagenest/config.json'),
      JSON.stringify({ url: base, token }, null, 2),
      { mode: 0o600 },
    );

    const albumsFromConfig = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'albums', 'list', '--scope', 'mine', '--json'],
      { cwd: root, env: { ...process.env, HOME: homeDir, XDG_CONFIG_HOME: '', PAGENEST_URL: '', PAGENEST_TOKEN: '' } },
    );
    const parsedAlbums = JSON.parse(albumsFromConfig.stdout);
    assert.ok(parsedAlbums.ok && parsedAlbums.items.some((a) => a.id === albumId));

    const cliUpload = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'upload', samplePngPath,
        '--url', base,
        '--token', token,
        '--album', albumId,
        '--visibility', 'public',
        '--title', 'Phase4 CLI Shot',
        '--format', 'json',
      ],
      { cwd: root },
    );
    const uploadedJson = JSON.parse(cliUpload.stdout);
    assert.equal(uploadedJson.ok, true);
    assert.equal(uploadedJson.items.length, 1);
    const cliImage = uploadedJson.items[0];
    assert.equal(cliImage.album_id, albumId);
    assert.ok(cliImage.url.startsWith(`${base}/media/${cliImage.id}/original`));

    const cliUploadMd = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'upload', samplePngPath,
        '--url', base,
        '--token', token,
        '--title', 'Phase4 MD Shot',
        '--format', 'markdown',
      ],
      { cwd: root },
    );
    assert.match(cliUploadMd.stdout.trim(), /^!\[Phase4 MD Shot\]\(http:\/\/127\.0\.0\.1:/);

    const cliSearch = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'search', 'Phase4 CLI Shot',
        '--url', base,
        '--token', token,
        '--scope', 'mine',
        '--limit', '10',
        '--json',
      ],
      { cwd: root },
    );
    const searchJson = JSON.parse(cliSearch.stdout);
    assert.ok(searchJson.ok && searchJson.items.some((item) => item.id === cliImage.id));

    const cliShare = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'share', 'create',
        '--url', base,
        '--token', token,
        '--type', 'image',
        '--id', cliImage.id,
        '--label', 'CLI Share Link',
        '--password', 'cli-pass-2026',
        '--no-download',
        '--expires', '7d',
        '--json',
      ],
      { cwd: root },
    );
    const shareJson = JSON.parse(cliShare.stdout);
    assert.equal(shareJson.ok, true);
    assert.ok(shareJson.share.url.includes('/s/'));
    assert.equal(shareJson.share.allow_download, false);
    assert.equal(shareJson.share.has_password, true);
    const cliAlbumCreate = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'albums', 'create', 'CLI Nested Album',
        '--url', base,
        '--token', token,
        '--description', 'Created via CLI',
        '--visibility', 'public',
        '--parent', albumId,
        '--sort', 'manual',
        '--json',
      ],
      { cwd: root },
    );
    const cliCreatedAlb = JSON.parse(cliAlbumCreate.stdout);
    assert.equal(cliCreatedAlb.ok, true);
    assert.equal(cliCreatedAlb.album.parent_id, albumId);
    assert.equal(cliCreatedAlb.album.default_sort, 'manual');

    const cliGet = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'get', cliImage.id, '--url', base, '--token', token, '--json'],
      { cwd: root },
    );
    const getJson = JSON.parse(cliGet.stdout);
    assert.equal(getJson.ok, true);
    assert.equal(getJson.image.id, cliImage.id);
    assert.ok(Array.isArray(getJson.image.palette));

    const cliUpdate = await execFileAsync(
      process.execPath,
      [
        join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
        'update', cliImage.id,
        '--url', base,
        '--token', token,
        '--title', 'CLI Updated Shot',
        '--description', 'Updated via Wave D CLI',
        '--tags', 'cli,waved',
        '--favorite', 'true',
        '--json',
      ],
      { cwd: root },
    );
    const updateJson = JSON.parse(cliUpdate.stdout);
    assert.equal(updateJson.ok, true);
    assert.equal(updateJson.image.title, 'CLI Updated Shot');
    assert.equal(updateJson.image.is_favorite, true);
    assert.ok(updateJson.image.tags.some((t) => t.name === 'cli'));

    const cliAi = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'ai', 'analyze', cliImage.id, '--url', base, '--token', token, '--json'],
      { cwd: root },
    );
    const aiJson = JSON.parse(cliAi.stdout);
    assert.equal(aiJson.enabled, false);
    assert.equal(aiJson.queued, false);
    assert.match(aiJson.message, /ai_tagging/i);

    const cliDeleteSoft = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'delete', cliImage.id, '--url', base, '--token', token, '--json'],
      { cwd: root },
    );
    const delSoftJson = JSON.parse(cliDeleteSoft.stdout);
    assert.equal(delSoftJson.ok, true);
    assert.equal(delSoftJson.trashed, true);
    const cliTrashCheck = await client.request('GET', '/api/trash');
    assert.equal(cliTrashCheck.status, 200);
    assert.ok(cliTrashCheck.json.items.some((item) => item.id === cliImage.id));

    const permUpload = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'upload', samplePngPath, '--url', base, '--token', token, '--title', 'CLI Perm Delete', '--format', 'json'],
      { cwd: root },
    );
    const permId = JSON.parse(permUpload.stdout).items[0].id;
    const cliDeletePerm = await execFileAsync(
      process.execPath,
      [join(root, 'integrations/mcp-cli/pagenest-cli.mjs'), 'delete', permId, '--url', base, '--token', token, '--permanent', '--json'],
      { cwd: root },
    );
    const delPermJson = JSON.parse(cliDeletePerm.stdout);
    assert.equal(delPermJson.ok, true);
    assert.equal(delPermJson.trashed, false);
    assert.equal(delPermJson.permanent, true);
    pass('Zero-dep CLI (pagenest-cli.mjs) config precedence + full lifecycle subcommands E2E');

    // 6. MCP Server E2E (NDJSON framing across initialize, ping, tools/list, and ALL 9 lifecycle tools)
    const mcpEnv = { PAGENEST_URL: base, PAGENEST_TOKEN: token };
    const expectedTools = [
      'upload_image',
      'search_images',
      'get_image',
      'update_image',
      'delete_image',
      'list_albums',
      'create_album',
      'create_share_link',
      'trigger_ai_analyze',
    ];
    const stage1 = await runMcpSession(mcpEnv, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ci-test', version: '1.0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'create_album',
          arguments: { title: 'MCP Lifecycle Album', description: 'Created by MCP', visibility: 'public', default_sort: 'manual' },
        },
      },
    ], { framing: 'ndjson' });

    const s1 = new Map(stage1.responses.map((r) => [r.id, r]));
    assert.equal(s1.get(1)?.result?.serverInfo?.name, 'pagenest-gallery-mcp');
    assert.equal(s1.get(1)?.result?.serverInfo?.version, '3.4.0');
    assert.deepEqual(s1.get(2)?.result, {});
    const toolNames = (s1.get(3)?.result?.tools || []).map((t) => t.name);
    assert.deepEqual(toolNames, expectedTools);
    const mcpCreateAlbumRes = s1.get(4)?.result;
    assert.equal(mcpCreateAlbumRes?.isError, false);
    const mcpAlbumId = mcpCreateAlbumRes?.structuredContent?.id;
    assert.ok(mcpAlbumId && /^[a-f0-9]{20}$/.test(mcpAlbumId));

    const stage2 = await runMcpSession(mcpEnv, [
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'upload_image',
          arguments: { file_path: samplePngPath, title: 'MCP Uploaded Frame', album_id: mcpAlbumId, visibility: 'public' },
        },
      },
    ], { framing: 'ndjson' });
    const mcpUploadRes = stage2.responses[0]?.result;
    assert.equal(mcpUploadRes?.isError, false);
    const mcpImg = mcpUploadRes?.structuredContent;
    assert.ok(mcpImg?.id && mcpImg?.url && mcpImg?.markdown && mcpImg?.viewer_url);
    assert.equal(mcpImg.album_id, mcpAlbumId);

    const stage3 = await runMcpSession(mcpEnv, [
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_image', arguments: { id: mcpImg.id } } },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'update_image',
          arguments: { id: mcpImg.id, title: 'MCP Updated Frame', description: 'Edited by MCP', tags: ['mcp', 'waved'], favorite: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'search_images',
          arguments: { query: 'MCP Updated Frame favorite:1', scope: 'mine', limit: 10 },
        },
      },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_albums', arguments: { scope: 'mine' } } },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'create_share_link',
          arguments: { target_type: 'album', target_id: mcpAlbumId, label: 'MCP Album Share', allow_download: false, expires_in: '7d' },
        },
      },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'trigger_ai_analyze', arguments: { image_id: mcpImg.id } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'delete_image', arguments: { id: mcpImg.id } } },
    ], { framing: 'ndjson' });

    const s3 = new Map(stage3.responses.map((r) => [r.id, r]));
    const mcpGetRes = s3.get(6)?.result;
    assert.equal(mcpGetRes?.isError, false);
    assert.equal(mcpGetRes?.structuredContent?.id, mcpImg.id);
    assert.ok(Array.isArray(mcpGetRes?.structuredContent?.palette));

    const mcpUpdateRes = s3.get(7)?.result;
    assert.equal(mcpUpdateRes?.isError, false);
    assert.equal(mcpUpdateRes?.structuredContent?.title, 'MCP Updated Frame');
    assert.equal(mcpUpdateRes?.structuredContent?.is_favorite, true);
    assert.ok(mcpUpdateRes?.structuredContent?.tags?.some((t) => t.name === 'mcp'));

    const mcpSearchRes = s3.get(8)?.result;
    assert.equal(mcpSearchRes?.isError, false);
    assert.ok(mcpSearchRes?.structuredContent?.items?.some((item) => item.id === mcpImg.id));

    const mcpAlbumsRes = s3.get(9)?.result;
    assert.equal(mcpAlbumsRes?.isError, false);
    assert.ok(mcpAlbumsRes?.structuredContent?.items?.some((alb) => alb.id === mcpAlbumId));

    const mcpShareRes = s3.get(10)?.result;
    assert.equal(mcpShareRes?.isError, false);
    const mcpShare = mcpShareRes?.structuredContent;
    assert.ok(mcpShare?.token && mcpShare?.url?.includes('/s/'));
    const shareCheck = await fetch(`${base}/api/s/${mcpShare.token}`);
    assert.equal(shareCheck.status, 200);
    const sharePayload = await shareCheck.json();
    assert.equal(sharePayload.locked, false);
    assert.equal(sharePayload.share?.allow_download, false);

    const mcpAiRes = s3.get(11)?.result;
    assert.equal(mcpAiRes?.isError, false);
    assert.equal(mcpAiRes?.structuredContent?.enabled, false);
    assert.equal(mcpAiRes?.structuredContent?.queued, false);
    assert.match(mcpAiRes?.structuredContent?.message || '', /ai_tagging/i);

    const mcpDeleteRes = s3.get(12)?.result;
    assert.equal(mcpDeleteRes?.isError, false);
    assert.equal(mcpDeleteRes?.structuredContent?.trashed, true);
    const trashCheck = await client.request('GET', '/api/trash');
    assert.ok(trashCheck.json.items.some((item) => item.id === mcpImg.id));
    const goneCheck = await client.request('GET', `/api/images/${mcpImg.id}`);
    assert.equal(goneCheck.status, 404);
    pass('Zero-dep MCP Server STDIO NDJSON E2E (initialize, ping, tools/list, all 9 lifecycle tools)');

    // 7. MCP Server Content-Length framing verification
    const clSession = await runMcpSession(mcpEnv, [
      { jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 21, method: 'ping' },
      { jsonrpc: '2.0', id: 22, method: 'tools/list' },
    ], { framing: 'content-length' });
    assert.equal(clSession.responses.length, 3);
    assert.equal(clSession.responses[0].id, 20);
    assert.deepEqual(clSession.responses[1].result, {});
    assert.equal(clSession.responses[2].result.tools.length, 9);
    pass('Zero-dep MCP Server Content-Length framing E2E (9 tools)');

    // 8. Incremental Folder Sync CLI (pagenest sync) E2E
    const syncRoot = join(scratch, 'sync-library');
    const nestedDir = join(syncRoot, 'trips', 'kyoto');
    await mkdir(nestedDir, { recursive: true });
    const makeUniquePng = (rgb) => execFileSync(phpBin, [
      '-r',
      `$im=imagecreatetruecolor(64,48);imagefill($im,0,0,imagecolorallocate($im,${rgb[0]},${rgb[1]},${rgb[2]}));imagepng($im);imagedestroy($im);`,
    ]);
    await writeFile(join(syncRoot, 'root-cover.png'), makeUniquePng([47, 111, 78]));
    await writeFile(join(nestedDir, 'temple.png'), makeUniquePng([180, 92, 54]));
    await writeFile(join(nestedDir, '.hidden.png'), makeUniquePng([10, 10, 10]));
    await writeFile(join(syncRoot, 'ignore.txt'), 'not media');

    const baseSyncArgs = [
      join(root, 'integrations/mcp-cli/pagenest-cli.mjs'),
      'sync',
      syncRoot,
      '--url', base,
      '--token', token,
      '--recursive',
      '--visibility', 'private',
      '--json',
    ];

    const dryRunRes = await execFileAsync(process.execPath, [...baseSyncArgs, '--dry-run'], { cwd: root });
    const dryRunJson = JSON.parse(dryRunRes.stdout);
    assert.equal(dryRunJson.ok, true);
    assert.equal(dryRunJson.dry_run, true);
    assert.equal(dryRunJson.total_files, 2);
    assert.equal(dryRunJson.would_upload, 2);
    assert.equal(dryRunJson.uploaded, 0);
    assert.deepEqual(dryRunJson.albums_to_create, ['trips', 'trips/kyoto']);
    await assert.rejects(readFile(join(syncRoot, '.pagenest-sync.json'), 'utf8'));

    const firstSyncRes = await execFileAsync(process.execPath, baseSyncArgs, { cwd: root });
    const firstSync = JSON.parse(firstSyncRes.stdout);
    assert.equal(firstSync.ok, true);
    assert.equal(firstSync.uploaded, 2);
    assert.equal(firstSync.skipped_cache, 0);
    assert.equal(firstSync.skipped_preflight, 0);
    assert.equal(firstSync.albums_created.length, 2);
    const stateContent = JSON.parse(await readFile(join(syncRoot, '.pagenest-sync.json'), 'utf8'));
    assert.equal(Object.keys(stateContent.files).length, 2);

    const secondSyncRes = await execFileAsync(process.execPath, baseSyncArgs, { cwd: root });
    const secondSync = JSON.parse(secondSyncRes.stdout);
    assert.equal(secondSync.ok, true);
    assert.equal(secondSync.uploaded, 0);
    assert.equal(secondSync.skipped_cache, 2);
    assert.equal(secondSync.skipped_preflight, 0);

    await rm(join(syncRoot, '.pagenest-sync.json'), { force: true });
    const preflightSyncRes = await execFileAsync(process.execPath, baseSyncArgs, { cwd: root });
    const preflightSync = JSON.parse(preflightSyncRes.stdout);
    assert.equal(preflightSync.ok, true);
    assert.equal(preflightSync.uploaded, 0);
    assert.equal(preflightSync.skipped_cache, 0);
    assert.equal(preflightSync.skipped_preflight, 2);
    const rebuiltState = JSON.parse(await readFile(join(syncRoot, '.pagenest-sync.json'), 'utf8'));
    assert.equal(Object.keys(rebuiltState.files).length, 2);
    pass('Zero-dep CLI incremental sync E2E (--dry-run, --recursive albums, cache skip, server preflight 0-byte skip)');
  } catch (error) {
    if (serverLog) console.error('PHP_SERVER_LOG:\n', serverLog.slice(-2000));
    throw error;
  } finally {
    if (phpServer && !phpServer.killed) phpServer.kill('SIGTERM');
    await rm(scratch, { recursive: true, force: true });
  }
}

await runPureUnitTests();
if (!process.argv.includes('--unit-only')) {
  await runLiveServerTests();
}
console.log(JSON.stringify({ ok: true, unit_only: process.argv.includes('--unit-only'), checks_count: checks.length, checks }, null, 2));
