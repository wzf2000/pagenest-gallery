#!/usr/bin/env node
// Controlled HTTPS provider responses are intercepted; no external request is sent.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const source = await readFile(new URL('public/assets/site-presentation-ui.js', root), 'utf8');
const css = await readFile(new URL('public/assets/style.css', root), 'utf8');
const output = process.env.QA_OUTPUT_DIR || '/tmp/evidence/validation/phase9';
const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
const origin = 'https://synthetic-gallery.example';
const events = [], unexpected = [], pageErrors = [], groups = [];
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route('**/*', async route => {
    const request = route.request(); const url = new URL(request.url());
    if (url.href === origin + '/') return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="top"></div><main id="admin"></main><div id="bottom"></div><div id="notice"></div></body></html>' });
    if (url.href === origin + '/style.css') return route.fulfill({ status: 200, contentType: 'text/css', body: css });
    if (['https://plausible.io/api/event', 'https://gateway.umami.is/api/send'].includes(url.href)) {
      if (request.method() === 'POST') events.push({ url: url.href, body: request.postDataJSON(), headers: await request.allHeaders() });
      return route.fulfill({ status: request.method() === 'OPTIONS' ? 204 : 202,
        headers: { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST,OPTIONS' }, body: request.method() === 'OPTIONS' ? '' : '{}' });
    }
    unexpected.push(request.url()); return route.abort();
  });
  const page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin + '/');
  const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  await page.evaluate(async url => {
    const module = await import(url); window.presentationModule = module;
    const node = (tag, className = '', text = '') => { const element = document.createElement(tag); element.className = className; element.textContent = text; return element; };
    window.settings = { top_banner: '', bottom_banner: '', cookie_notice_enabled: false, cookie_title: 'Synthetic Cookie choice', cookie_text: 'Synthetic necessary and optional analytics explanation.', analytics_enabled: false, analytics_provider: 'none', analytics_endpoint: '', analytics_site_id: '', analytics_domain: '', version: 'a'.repeat(32) };
    window.choice = null; window.calls = []; window.failRevoke = false;
    window.display = () => ({ banners: { top_html: window.topHTML || '', bottom_html: '' }, cookie_notice: { enabled: window.settings.cookie_notice_enabled || window.settings.analytics_enabled, title: settings.cookie_title, text: settings.cookie_text, version: settings.version, choice: window.choice, analytics_accepted: window.choice === 'analytics', expires_in_days: 30 }, analytics: { enabled: settings.analytics_enabled, provider: settings.analytics_provider, endpoint: settings.analytics_endpoint, site_id: settings.analytics_site_id, domain: settings.analytics_domain } });
    window.ctx = { el: node, state: { routeVersion: 1, site: { display: display() }, user: { id: '12345678901234567890', role: 'admin' }, features: { management: true } },
      api: async (path, options = {}) => { calls.push({ path, method: options.method || 'GET', body: options.body });
        if (path === '/api/cookie-consent') {
          if (options.method === 'DELETE') { if (window.failRevoke) throw new Error('Synthetic revocation failure'); window.choice = null; }
          else if (options.method === 'POST') { if (options.body.version !== settings.version) throw new Error('Synthetic stale version'); window.choice = options.body.analytics ? 'analytics' : 'necessary'; }
          return { ok: true, display: display() };
        }
        if (path === '/api/manage/presentation') {
          if (options.method === 'PATCH') { window.settings = { ...settings, ...options.body, version: 'b'.repeat(32) }; window.choice = null; }
          return { settings: { ...settings }, display: display() };
        }
        throw new Error('Unexpected synthetic API path');
      }, refreshSite: async () => { ctx.state.site.display = display(); return ctx.state.site; } };
    window.controller = module.mountSiteDisplay(ctx, { top: document.querySelector('#top'), bottom: document.querySelector('#bottom'), notice: document.querySelector('#notice') });
  }, moduleUrl);

  await page.evaluate(() => { controller.trackPage('/'); controller.trackPage('/image/0123456789abcdef0123?token=private#secret'); });
  await page.waitForTimeout(50); assert.equal(events.length, 0); assert.equal(await page.locator('#notice').isVisible(), false);
  await page.evaluate(() => {
    window.topHTML = '<p>Safe <strong>banner</strong><img src=x onerror="window.presentationProbe=1"><script>window.presentationProbe=1</script><a href="javascript:window.presentationProbe=1">Bad</a><a href="https://example.org/help" onclick="window.presentationProbe=1">Help</a></p>';
    ctx.state.site.display = display(); controller.refresh(ctx.state.site.display);
  });
  assert.equal(await page.locator('#top strong').innerText(), 'banner');
  assert.equal(await page.locator('#top script,#top img,#top [onclick],#top a[href^="javascript:"]').count(), 0);
  assert.equal(await page.evaluate(() => window.presentationProbe), undefined);
  groups.push('Disabled default sends no analytics requests and display banners retain only fixed safe DOM elements and URLs');

  await page.evaluate(() => { Object.assign(settings, { analytics_enabled: true, analytics_provider: 'plausible', analytics_endpoint: 'https://plausible.io/api/event', analytics_domain: 'gallery.example.org' }); ctx.state.site.display = display(); controller.refresh(ctx.state.site.display); controller.trackPage('/'); });
  await page.waitForTimeout(50); assert.equal(events.length, 0);
  await page.locator('#cookie-analytics').click(); await page.waitForFunction(() => document.querySelector('[data-cookie-status]').textContent.includes('页面统计'));
  await page.waitForTimeout(100); assert.equal(events.length, 1);
  await page.evaluate(() => { controller.trackPage('/image/0123456789abcdef0123?token=SYNTHETIC_SECRET#private'); });
  await page.waitForTimeout(50); assert.equal(events.length, 2);
  assert.deepEqual(events[1].body, { name: 'pageview', domain: 'gallery.example.org', url: origin + '/image' });
  assert.equal(events[1].headers.cookie, undefined); assert.equal(events[1].headers.referer, undefined);
  const acceptedCount = events.length;
  await page.locator('#cookie-settings').click(); await page.locator('#cookie-necessary').click(); await page.waitForFunction(() => document.querySelector('[data-cookie-status]').textContent.includes('仅必要'));
  await page.evaluate(() => controller.trackPage('/explore/recent')); await page.waitForTimeout(60); assert.equal(events.length, acceptedCount);
  groups.push('Only explicit analytics choice emits controlled Plausible events; identifiers, search/query/hash, cookies and referrer are omitted and necessary-only stops future events');

  await page.locator('#cookie-settings').click(); await page.locator('#cookie-analytics').click(); await page.waitForTimeout(100); const beforeFailure = events.length;
  await page.evaluate(async () => { window.failRevoke = true; await controller.revoke(); controller.refresh(display()); controller.trackPage('/explore/albums'); });
  await page.waitForTimeout(60); assert.equal(events.length, beforeFailure);
  await page.evaluate(() => { window.failRevoke = false; controller.destroy(); window.choice = 'analytics'; Object.assign(settings, { analytics_provider: 'umami', analytics_endpoint: 'https://gateway.umami.is/api/send', analytics_domain: '', analytics_site_id: '12345678-1234-1234-1234-123456789012' }); ctx.state.site.display = display(); window.controller = presentationModule.mountSiteDisplay(ctx, { top: document.querySelector('#top'), bottom: document.querySelector('#bottom'), notice: document.querySelector('#notice') }); controller.trackPage('/user/SyntheticPrivate/albums?password=SYNTHETIC_SECRET#fragment'); });
  await page.waitForTimeout(70); assert.equal(events.length, beforeFailure + 1);
  assert.equal(events.at(-1).body.payload.url, '/profile'); assert.equal(events.at(-1).body.payload.website, '12345678-1234-1234-1234-123456789012');
  assert.equal(events.at(-1).body.payload.hostname, 'synthetic-gallery.example');
  await page.evaluate(() => { history.replaceState(null, '', '/shot/0123456789abcdef0123?token=SYNTHETIC_SECRET'); ctx.canonicalPath = path => path.startsWith('/shot/') ? '/image/0123456789abcdef0123' : path; });
  await page.locator('#cookie-settings').click(); await page.locator('#cookie-analytics').click(); await page.waitForTimeout(80);
  assert.equal(events.length, beforeFailure + 2); assert.equal(events.at(-1).body.payload.url, '/image');
  await page.evaluate(() => { history.replaceState(null, '', '/'); delete ctx.canonicalPath; });
  await page.evaluate(() => { controller.trackPage('/settings/password?token=secret'); controller.trackPage('/manage/users'); controller.trackPage('https://outside.example.org/image/0123456789abcdef0123'); controller.trackPage('/mine'); Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' }); controller.trackPage('/explore/tags'); });
  await page.waitForTimeout(60); assert.equal(events.length, beforeFailure + 2);
  assert.equal(JSON.stringify(events).includes('SYNTHETIC_SECRET'), false);
  groups.push('Revocation stops tracking even on API failure and later stale refresh; Umami receives only route category and browser privacy preferences/security-page exclusions hold');

  await page.evaluate(async () => { Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null }); await presentationModule.renderDisplayAdmin(ctx, document.querySelector('#admin')); });
  await page.locator('#site-display-form').waitFor(); await page.locator('#display-analytics_provider').selectOption('plausible');
  assert.equal(await page.locator('#display-analytics_endpoint').inputValue(), 'https://plausible.io/api/event');
  assert.equal(await page.locator('#display-analytics_endpoint').evaluate(input => input.readOnly), true);
  assert.equal(await page.locator('#display-analytics_site_id').inputValue(), '12345678-1234-1234-1234-123456789012');
  assert.equal(await page.locator('#display-analytics_site_id').isHidden(), true); assert.equal(await page.locator('#display-analytics_site_id').isDisabled(), true);
  await page.locator('#display-analytics_domain').fill('gallery.example.org');
  await page.locator('#display-analytics_provider').selectOption('none');
  assert.equal(await page.locator('#display-analytics_endpoint').inputValue(), ''); assert.equal(await page.locator('#display-analytics_domain').inputValue(), 'gallery.example.org');
  assert.equal(await page.locator('#display-analytics_domain').isHidden(), true); assert.equal(await page.locator('#display-analytics_domain').isDisabled(), true);
  assert.equal(await page.locator('#display-analytics_site_id').inputValue(), '12345678-1234-1234-1234-123456789012');
  assert.equal(await page.locator('#display-analytics_site_id').isHidden(), true); assert.equal(await page.locator('#display-analytics_site_id').isDisabled(), true);
  assert.equal(await page.locator('#display-analytics_enabled').isChecked(), false); assert.equal(await page.locator('#display-analytics_enabled').isDisabled(), true);
  await page.locator('#display-top_banner').fill('**Synthetic display**'); await page.locator('#display-analytics_enabled').uncheck();
  await page.locator('#site-display-form button[type="submit"]').click(); await page.waitForFunction(() => document.querySelector('#site-display-form [role="status"]').textContent.includes('已保存'));
  const savedPayload = await page.evaluate(() => calls.filter(call => call.path === '/api/manage/presentation' && call.method === 'PATCH').at(-1).body);
  assert.equal(savedPayload.analytics_provider, 'none'); assert.equal(savedPayload.analytics_endpoint, ''); assert.equal(savedPayload.analytics_domain, ''); assert.equal(savedPayload.analytics_site_id, ''); assert.equal(savedPayload.analytics_enabled, false);
  const layout = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth })); assert.equal(layout.scroll, layout.width);
  groups.push('Administrator display form binds provider-specific official read-only endpoints, retains hidden disabled local drafts while clearing incompatible submitted identifiers, saves safely and fits a 390px viewport');
  assert.deepEqual(unexpected, []); assert.deepEqual(pageErrors, []);
  await mkdir(output, { recursive: true });
  const report = { ok: true, format: 'pro-presentation-ui-v1', groups, group_count: groups.length, browser_page_errors: 0,
    unexpected_requests: 0, provider_http_responses_intercepted: events.length, real_external_requests: 0,
    uses_synthetic_state_only: true, unconfigured_or_necessary_analytics_requests: 0, third_party_scripts_loaded: 0, production_changed: false };
  await writeFile(output + '/presentation-browser-report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally { await browser?.close(); }
