import { readFile, mkdir, writeFile, unlink, lstat, realpath, access } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import assert from 'node:assert/strict';

// Clear proxies before Playwright is imported or its browser is started.
export function clearProxyEnvironment() {
  for (const key of Object.keys(process.env)) if (/^(http|https|all)_proxy$/i.test(key)) delete process.env[key];
  process.env.NO_PROXY = '*'; process.env.no_proxy = '*';
}
clearProxyEnvironment();

function argumentsForReview() {
  const args = {};
  const names = new Set(['base', 'fixture', 'root', 'output', 'round', 'views']);
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    assert.ok(key.startsWith('--') && names.has(key.slice(2)) && process.argv[i + 1], 'Expected a documented --name value pair');
    args[key.slice(2)] = process.argv[i + 1];
  }
  return args;
}

export async function loadUXConfig(label = 'review') {
  const args = argumentsForReview();
  const root = resolve(args.root || process.env.UX13_ROOT || fileURLToPath(new URL('../..', import.meta.url)));
  await access(join(root, 'public/shell.html'));
  const candidate = args.base || process.env.UX13_BASE_URL || 'http://127.0.0.1:18813';
  const url = new URL(candidate);
  assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password
    && !url.search && !url.hash && url.pathname === '/' && Number(url.port) >= 18000 && Number(url.port) < 20000
    && Number(url.port) !== 18771, 'Use an independent http://127.0.0.1:18xxx fixture service; production 18771 is forbidden');
  const base = url.origin;
  const fixtureFile = resolve(args.fixture || process.env.UX13_FIXTURE || '/tmp/ux13-qa/runtime/fixture.json');
  assert.ok(fixtureFile.startsWith('/tmp/'), 'Fixture descriptor must remain in a private temporary runtime');
  const fileInfo = await lstat(fixtureFile);
  assert.ok(fileInfo.isFile() && !fileInfo.isSymbolicLink() && (fileInfo.mode & 0o077) === 0, 'Use a private mode0600 synthetic fixture descriptor');
  assert.equal(await realpath(fixtureFile), fixtureFile, 'Fixture ancestors must not redirect into another runtime');
  const fixture = JSON.parse(await readFile(fixtureFile, 'utf8'));
  assert.equal(fixture.synthetic_only, true);
  assert.ok(['ux12-synthetic-fixture-v1', 'ux13-synthetic-fixture-v1'].includes(fixture.format), 'Require the repository synthetic fixture generator');
  assert.equal(fixture.runtime, dirname(fixtureFile), 'Fixture descriptor and synthetic runtime must agree');
  assert.match(fixture.username, /^ux(?:12|13)_[A-Za-z0-9_-]+$/);
  assert.ok(typeof fixture.password === 'string' && fixture.password.length >= 8);
  for (const key of ['user_id', 'primary_album_id', 'image_id']) assert.match(fixture[key], /^[a-f0-9]{20}$/);
  const round = args.round || process.env.UX13_ROUND || String(label);
  assert.match(round, /^[A-Za-z0-9_-]{1,64}$/);
  const output = resolve(args.output || process.env.UX13_OUTPUT_DIR
    || join(process.env.UX13_OUTPUT_ROOT || '/tmp/evidence/validation/ux13/reusable', round));
  assert.ok(isAbsolute(output) && output !== fixture.runtime && !output.startsWith(fixture.runtime + '/')
    && output !== '/www/wwwroot' && !output.startsWith('/www/wwwroot/') && !/\/private\/production(?:\/|$)/.test(output), 'Reports must not overwrite a fixture or production runtime/web root');
  const playwrightPath = process.env.PLAYWRIGHT_CORE_PATH
    || '';
  const executablePath = process.env.BROWSER_BIN
    || join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1193/chrome-linux/headless_shell');
  return { root, base, fixtureFile, fixture, runtime: fixture.runtime, round, output, playwrightPath, executablePath, args };
}

export async function launchUXBrowser(config) {
  clearProxyEnvironment();
  assert.ok(isAbsolute(config.playwrightPath) && isAbsolute(config.executablePath), 'Browser and Playwright overrides must be local absolute paths');
  const { chromium } = await import(pathToFileURL(config.playwrightPath).href);
  return chromium.launch({ executablePath: config.executablePath, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'] });
}

export function localURL(base, path) {
  const url = new URL(path, base);
  assert.equal(url.origin, base, 'Review requests must remain on the explicit loopback service');
  return url.href;
}

export async function cleanupFixtureSessions(context, config) {
  if (!context) return;
  const cookies = await context.cookies(config.base);
  const directory = join(config.runtime, 'sessions');
  const info = await lstat(directory);
  assert.ok(info.isDirectory() && !info.isSymbolicLink());
  assert.equal(await realpath(directory), directory);
  for (const cookie of cookies.filter(cookie => cookie.name === 'gallery_session')) {
    assert.match(cookie.value, /^[A-Za-z0-9,-]{16,128}$/);
    const file = join(directory, 'sess_' + cookie.value);
    try {
      const stat = await lstat(file);
      assert.ok(stat.isFile() && !stat.isSymbolicLink());
      await unlink(file);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export async function checkRound(number, work, { width = 1440, height = 1000 } = {}) {
  const config = await loadUXConfig('round-' + String(number).padStart(2, '0'));
  const { fixture, base, output: out } = config;
  await mkdir(out, { recursive: true });
  const errors = [], outside = [], checks = [];
  const report = { round: number, ok: false, synthetic_only: true, checks, errors, outside,
    production_or_cloud_requests: 0, fixture_format: fixture.format };
  let browser, context, page, csrf;
  const note = (name, condition = true) => { assert.ok(condition, name); checks.push(name); };
  try {
    browser = await launchUXBrowser(config);
    context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (/^https?:$/.test(url.protocol) && url.origin !== base) { outside.push(url.origin); await route.abort(); }
      else await route.continue();
    });
    const api = async (path, options = {}) => {
      assert.ok(path.startsWith('/api/'));
      const response = await context.request.fetch(localURL(base, path), options);
      assert.ok(response.ok(), path + ':' + response.status());
      return response.json();
    };
    csrf = (await api('/api/session')).csrf;
    const logged = await api('/api/auth/login', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, data: { username: fixture.username, password: fixture.password } });
    assert.equal(logged.user?.id, fixture.user_id, 'The HTTP service must be the synthetic fixture runtime');
    csrf = logged.csrf;
    const go = async (path, selector) => { await page.goto(localURL(base, path)); if (selector) await page.locator(selector).first().waitFor(); };
    await work({ page, context, api, csrf, go, base, fixture, note, assert });
    await page.evaluate(async () => {
      await Promise.all([...document.images].filter(image => { const r = image.getBoundingClientRect(); return r.width && r.height && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight && image.complete && image.naturalWidth; }).map(image => image.decode().catch(() => {})));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.screenshot({ path: out + '/after.png', animations: 'disabled' });
    const geometry = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth }));
    note('No horizontal page overflow', geometry.scroll <= geometry.width + 1);
    note('No JavaScript page errors', errors.length === 0); note('No external network requests', outside.length === 0);
    report.ok = true;
  } catch (error) {
    report.failure = error.message;
    if (page) await page.screenshot({ path: out + '/failure.png' }).catch(() => {});
  } finally {
    try { await cleanupFixtureSessions(context, config); }
    catch (error) { report.ok = false; report.session_cleanup_failure = error.message; }
    await context?.close().catch(() => {}); await browser?.close().catch(() => {});
    await writeFile(out + '/report.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  console.log(JSON.stringify({ round: number, ok: report.ok, checks: checks.length, report: out + '/report.json', failure: report.failure }));
  if (!report.ok) process.exitCode = 1;
}
