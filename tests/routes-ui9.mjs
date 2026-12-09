// Focused pure path/translation boundary checks; no browser, network or user data.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../public/assets/site-routes-ui.js', import.meta.url), 'utf8');
const ui = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const id = 'a'.repeat(20);
const site = { presentation: { routes: { image: 'i', album: 'collection', user: 'u', seo: true }, aliases: { image: ['image', 'photo'], album: ['album'], user: ['user', 'people'] } } };
let checks = 0;
function equal(actual, expected) { assert.equal(actual, expected); checks++; }
for (const prefix of ['image', 'i', 'photo']) {
  equal(ui.canonicalPath('/' + prefix + '/' + id, site), '/image/' + id);
  equal(ui.canonicalPath('/' + prefix + '/' + id + '/hello-world?q=one#details', site), '/image/' + id + '?q=one#details');
  equal(ui.preferredPath('/' + prefix + '/' + id + '/hello-world?q=one#details', site), '/i/' + id + '/hello-world?q=one#details');
}
equal(ui.canonicalPath('/collection/' + id + '/%E6%B5%8B%E8%AF%95', site), '/album/' + id);
equal(ui.canonicalPath('/i/' + id + '/' + encodeURIComponent('𐐨'.repeat(80)), site), '/image/' + id);
equal(ui.preferredPath('/image/' + id + '/' + encodeURIComponent('𐐨'.repeat(100)), site), '/i/' + id + '/' + encodeURIComponent('𐐨'.repeat(100)));
const oversizedSlug = '/i/' + id + '/' + encodeURIComponent('𐐨'.repeat(101));
equal(ui.canonicalPath(oversizedSlug, site), oversizedSlug);
equal(ui.preferredPath(oversizedSlug, site), oversizedSlug);
const overlongAsciiSlug = '/i/' + id + '/' + 'a'.repeat(401);
equal(ui.canonicalPath(overlongAsciiSlug, site), overlongAsciiSlug);
equal(ui.preferredPath('/album/' + id, site), '/collection/' + id);
equal(ui.canonicalPath('/people/test_name/albums?page=2#here', site), '/user/test_name/albums?page=2#here');
equal(ui.preferredPath('/user/test_name/albums?page=2', site), '/u/test_name/albums?page=2');
for (const value of ['/api/images', '/media/' + id + '/original', '/image/' + id + '/delete/' + 'b'.repeat(48), '/image/' + id + '/a/b', '/image/not-an-id', '/user/aa', '/unknown/' + id, 'https://example.invalid/image/' + id, '//example.invalid/image/' + id, '/i/' + id + '/%2f', '/i/' + id + '/%252f', '/i/' + id + '/%5c', '/i/' + id + '/%0a', '/i/../image/' + id, '/i/%2e%2e/image/' + id, '/image/' + id + '/oops\\path', '/image/' + id + '?a=\n']) {
  equal(ui.canonicalPath(value, site), value);
  equal(ui.preferredPath(value, site), value);
}
equal(ui.preferredPath('/image/' + id, { presentation: { routes: { image: 'api' } } }), '/image/' + id);
equal(ui.preferredPath('/image/' + id, { presentation: { routes: { image: 'user' } } }), '/image/' + id);
equal(ui.canonicalPath('/api/' + id, { presentation: { aliases: { image: ['api'] } } }), '/api/' + id);
equal(ui.canonicalPath('/photo/' + id, { presentation: { aliases: { image: ['photo'], album: ['photo'] } } }), '/photo/' + id);
const english = JSON.parse(fs.readFileSync(new URL('../public/assets/locales/en.json', import.meta.url), 'utf8'));
const chinese = JSON.parse(fs.readFileSync(new URL('../public/assets/locales/zh-CN.json', import.meta.url), 'utf8'));
assert(Object.keys(english).length >= 60);
for (const [label, translated] of Object.entries(english)) { equal(ui.translateLabel(label, 'en'), translated); equal(ui.translateLabel(label, 'zh-CN'), chinese[label]); }
equal(ui.translateLabel('User-authored content untouched', 'en'), 'User-authored content untouched');
equal(ui.translateLabel('__proto__', 'en'), '__proto__');
equal(ui.translateLabel('登录', 'unsupported'), '登录');
equal(ui.translateLabel('登录', 'en'), 'Log in');
console.log(JSON.stringify({ ok: true, groups: 3, checks, known_interface_phrases: Object.keys(english).length, external_requests: 0, browser_ui_verified: false }));
