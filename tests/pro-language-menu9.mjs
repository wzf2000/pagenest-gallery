// Real Chromium checks for the optional language entry in the application shell.
// HTTP is fulfilled from source and synthetic bootstrap data; no server or account.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
const base = 'http://gallery-ui.example';
const groups = [], errors = [], external = [];
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage(); let language = 'zh-CN';
    page.on('pageerror', error => errors.push(error.message));
    const presentation = () => ({ routes: { image: 'pictures', album: 'collections', user: 'people', seo: true }, aliases: {}, languages: { enabled: true, default: 'zh-CN', automatic: true, supported: ['zh-CN', 'en'] }, language });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== base) { external.push(url.origin); return route.abort(); }
      const data = url.pathname === '/api/site' ? { site: { name: 'Synthetic Gallery', private: false, home_mode: 'landing', home_title: 'Synthetic Gallery', presentation: presentation(), abuse: { captcha_enabled: false } } }
        : url.pathname === '/api/features' ? { features: { accounts: true, uploads: false, albums: false, search: true, management: false }, limits: {} }
        : url.pathname === '/api/session' ? { user: null, csrf: 'synthetic-browser-csrf', two_factor_pending: false }
        : url.pathname === '/api/auth/providers' ? { github: { enabled: false, configured: false } }
        : url.pathname === '/api/language' ? (() => { language = route.request().postDataJSON().language; return { presentation: presentation() }; })() : null;
      if (data) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      const relative = url.pathname.startsWith('/assets/') ? url.pathname.slice(1) : 'shell.html';
      const file = resolve(root, 'public', relative);
      const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' }[extname(file)] || 'application/octet-stream';
      return route.fulfill({ status: 200, contentType: mime, body: await readFile(file) });
    });
    await page.goto(base);
    await page.locator('#view h1').waitFor();
    await page.locator('#top-left-toggle').waitFor({ state: 'visible' });
    const bounds = await page.evaluate(() => {
      const toggle = document.querySelector('#top-left-toggle').getBoundingClientRect();
      const explore = document.querySelector('#explore-menu-toggle').getBoundingClientRect();
      const logo = document.querySelector('#site-logo').getBoundingClientRect();
      return { toggle: { left: toggle.left, right: toggle.right }, explore: { left: explore.left, right: explore.right, visible: getComputedStyle(document.querySelector('#explore-menu-toggle')).display !== 'none' }, logo: { left: logo.left, right: logo.right }, viewport: innerWidth, scroll: document.documentElement.scrollWidth };
    });
    assert.equal(bounds.scroll, width);
    if (width === 1440) assert.ok(bounds.explore.left >= bounds.toggle.right, JSON.stringify(bounds));
    await page.locator('#top-left-toggle').click();
    await page.locator('#interface-language').waitFor({ state: 'visible' });
    await page.locator('#interface-language').selectOption('en');
    await page.waitForFunction(() => document.documentElement.lang === 'en');
    await page.locator('#top-left-toggle').click();
    await page.locator('#interface-language').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#interface-language').inputValue(), 'en');
    assert.equal(await page.locator('#site-language-selector').count(), 1);
    assert.equal(await page.locator('#interface-language').count(), 1);
    assert.equal(await page.locator('#view h1').innerText(), 'Synthetic Gallery');
    await page.locator('#interface-language').selectOption('zh-CN');
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    await page.locator('#top-left-toggle').click();
    await page.locator('#interface-language').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#interface-language').inputValue(), 'zh-CN');
    groups.push({ width, selector_survives_account_menu_rebuild: true, language_round_trip: true, no_horizontal_overflow: true, desktop_controls_do_not_overlap: width === 1440 ? true : null });
    await context.close();
  }
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  const report = { ok: true, format: 'language-menu-browser-v1', groups, group_count: groups.length, page_errors: errors.length, external_requests: external.length, uses_mock_bootstrap: true, real_provider_or_account_access: false };
  const directory = '/tmp/evidence/validation/phase9'; await mkdir(directory, { recursive: true });
  await writeFile(directory + '/language-menu-browser-report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
}
