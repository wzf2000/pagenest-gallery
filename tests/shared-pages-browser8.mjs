#!/usr/bin/env node
// Parse only synthetic rendered page fragments in real Chromium; no external requests.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const vectors = JSON.parse(input);
assert.ok(Array.isArray(vectors) && vectors.length > 0 && vectors.length <= 30);
const { chromium } = await import(process.env.PLAYWRIGHT_CORE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_CORE_PATH).href : 'playwright-core');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || '', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext();
  await context.route('**/*', route => route.request().url() === 'https://synthetic-page.test/'
    ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
    : route.abort());
  const page = await context.newPage();
  let dialogs = 0;
  const errors = [];
  page.on('dialog', async dialog => { dialogs += 1; await dialog.dismiss(); });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('https://synthetic-page.test/');
  const source = await readFile(new URL('../public/assets/content-pages-ui.js', import.meta.url), 'utf8');
  const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  await page.evaluate(async url => { window.renderPage = (await import(url)).renderContentPage; }, moduleUrl);
  for (const html of vectors) {
    assert.equal(typeof html, 'string');
    assert.ok(html.length <= 100000);
    await page.evaluate(() => { window.pageProbe = 0; });
    await page.setContent('<!doctype html><html><body><main>' + html + '</main></body></html>');
    const result = await page.evaluate(() => ({
      probe: window.pageProbe,
      active: document.querySelectorAll('script,style,svg,math,img,iframe,object,embed,form,input').length,
      eventAttributes: [...document.querySelectorAll('*')].some(node => [...node.attributes].some(attr => /^on/i.test(attr.name))),
      unsafeLinks: [...document.querySelectorAll('a')].some(node => !/^(?:https?:|mailto:|\/|#)/i.test(node.getAttribute('href') || '')),
      links: document.querySelectorAll('a').length,
    }));
    assert.equal(result.probe, 0); assert.equal(result.active, 0);
    assert.equal(result.eventAttributes, false); assert.equal(result.unsafeLinks, false);
    const rendered = await page.evaluate(html => {
      document.body.replaceChildren(); const root = document.createElement('div'); document.body.append(root);
      const ctx = { state: { routeVersion: 1, site: { name: 'Synthetic pages' } }, el: (tag, className = '', text = '') => {
        const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
      } };
      window.renderPage(ctx, root, { title: '<img src=x onerror=window.pageProbe=1>', rendered_html: html }, 1);
      return { active: root.querySelectorAll('script,style,svg,math,img,iframe,object,embed,form,input').length,
        eventAttributes: [...root.querySelectorAll('*')].some(node => [...node.attributes].some(attr => /^on/i.test(attr.name))),
        titleIsText: root.querySelector('h1').textContent.includes('<img'), probe: window.pageProbe,
        links: root.querySelectorAll('a').length };
    }, html);
    assert.deepEqual(rendered, { active: 0, eventAttributes: false, titleIsText: true, probe: 0, links: result.links });
  }
  const unexpected = await page.evaluate(() => {
    const root = document.createElement('div'); document.body.append(root);
    const ctx = { state: { routeVersion: 1, site: {} }, el: (tag, className = '', text = '') => {
      const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
    } };
    window.renderPage(ctx, root, { title: 'Untrusted markup probe', rendered_html:
      '<p onclick="window.pageProbe=1">Hello<script>window.pageProbe=1</script><svg onload="window.pageProbe=1"></svg><img src=x onerror="window.pageProbe=1"><a href="javascript:window.pageProbe=1">Bad</a><a href="https://example.test/" onclick="window.pageProbe=1">Safe</a></p>' }, 1);
    return { active: root.querySelectorAll('script,style,svg,math,img,iframe,object,embed,form,input').length,
      eventAttributes: [...root.querySelectorAll('*')].some(node => [...node.attributes].some(attr => /^on/i.test(attr.name))),
      links: [...root.querySelectorAll('a')].map(node => node.getAttribute('href')), probe: window.pageProbe };
  });
  assert.deepEqual(unexpected, { active: 0, eventAttributes: false, links: ['https://example.test/'], probe: 0 });
  assert.equal(dialogs, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, vectors: vectors.length, page_errors: 0, dialogs: 0,
    ui_allowlist_verified: true, unexpected_markup_probe_passed: true, external_requests_permitted: false }));
} finally {
  await browser?.close();
}
