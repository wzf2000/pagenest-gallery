// Focused integration helpers: no provider, application server or user data.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = await fs.readFile(new URL('../public/assets/app.js', import.meta.url), 'utf8');
const routeSource = await fs.readFile(new URL('../public/assets/site-routes-ui.js', import.meta.url), 'utf8');
const { canonicalPath } = await import('data:text/javascript;base64,' + Buffer.from(routeSource).toString('base64'));
const groups = [];
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const state = { routeVersion: 1, uploadGeneration: 1, site: { presentation: { routes: { image: 'pictures', album: 'collections', user: 'people' }, aliases: {} } } };
const location = { origin: 'https://gallery.example' };
let mounts = 0, destroyed = 0, capturedError = null, nextMount;
const uploadSlot = { isConnected: true, children: [], replaceChildren(...children) { this.children = children; }, append(...children) { this.children.push(...children); }, focus() {} };
const uploadForm = {}, errorBox = { textContent: '', hidden: true };
const context = vm.createContext({ state, location, canonicalPath, TextEncoder, URL,
  $: selector => selector === '#upload-challenge' ? uploadSlot : selector === '[data-error]' ? errorBox : uploadForm,
  makeButton: (label, className, onClick) => ({ textContent: label, className, disabled: false, click: onClick }), uiContext: () => ({ state }), errorArea: (_form, error) => { capturedError = error; },
  mountChallenge: () => { mounts++; return nextMount ? nextMount() : Promise.resolve({ token: async () => 'ephemeral-proof', reset() {}, destroy() { destroyed++; } }); },
});
vm.runInContext(section('function imageViewerPath(', 'function safeShareTitle(')
  + section('function mountUploadChallenge(', 'function chunkContext('), context);
const id = 'a'.repeat(20);
assert.equal(context.imageViewerPath({ id, url_viewer: location.origin + '/pictures/' + id + '/readable-title' }), '/pictures/' + id + '/readable-title');
for (const url_viewer of ['https://other.example/pictures/' + id + '/title', location.origin + '/pictures/' + 'b'.repeat(20), location.origin + '/pictures/' + id + '?key=hidden', location.origin + '/pictures/' + id + '#token=hidden', 'https://user:pass@gallery.example/pictures/' + id]) {
  assert.equal(context.imageViewerPath({ id, url_viewer }), '/image/' + id);
}
assert.equal(context.imageViewerPath({ id: '../wrong' }), '/');
groups.push('Preferred SEO links must be same origin and identify the exact media without credentials, query or fragment');

const dialog = { open: true };
context.mountUploadChallenge(dialog, 1); await state.uploadChallengeReady;
const first = state.uploadChallenge;
context.mountUploadChallenge(dialog, 1); await state.uploadChallengeReady;
assert.equal(mounts, 1); assert.equal(state.uploadChallenge, first);
state.routeVersion = 2; context.mountUploadChallenge(dialog, 1); await state.uploadChallengeReady;
assert.equal(mounts, 2); assert.notEqual(state.uploadChallenge, first); assert.equal(destroyed, 1);
assert.equal(await context.requestUploadCaptchaToken(), 'ephemeral-proof');
groups.push('An open upload keeps its queue while a new route version replaces the destroyed challenge');

let resolveOld;
nextMount = () => new Promise(resolve => { resolveOld = resolve; });
state.routeVersion = 3; context.mountUploadChallenge(dialog, 1); const pendingOld = state.uploadChallengeReady;
nextMount = null; state.routeVersion = 4; context.mountUploadChallenge(dialog, 1); await state.uploadChallengeReady;
const current = state.uploadChallenge;
let staleDestroyed = 0;
resolveOld({ token: async () => 'stale', destroy() { staleDestroyed++; } }); await pendingOld;
assert.equal(state.uploadChallenge, current); assert.equal(staleDestroyed, 1);
groups.push('A delayed provider mount from an old route cannot replace the current proof controller');

nextMount = () => Promise.reject(new Error('synthetic-provider-offline'));
state.routeVersion = 5; context.mountUploadChallenge(dialog, 1); await state.uploadChallengeReady;
assert.equal(capturedError?.message, 'synthetic-provider-offline');
await assert.rejects(context.requestUploadCaptchaToken(), /synthetic-provider-offline/);
groups.push('Provider loading failures keep upload submission closed instead of omitting a required proof');

nextMount = null;
state.uploadGeneration = 2; state.routeVersion = 6;
context.mountUploadChallenge(dialog, 2); await state.uploadChallengeReady;
const sameRouteFirst = state.uploadChallenge; const sameRouteMounts = mounts;
state.uploadGeneration = 3;
context.mountUploadChallenge(dialog, 3); await state.uploadChallengeReady;
assert.equal(mounts, sameRouteMounts + 1); assert.notEqual(state.uploadChallenge, sameRouteFirst);
assert.equal(state.uploadChallengeGeneration, 3); assert.equal(state.uploadChallengeVersion, 6);
groups.push('A new upload-dialog generation on the same route replaces the previous challenge');

const nativeSource = await fs.readFile(new URL('../public/assets/sharing-free-ui.js', import.meta.url), 'utf8');
const { shareMedia } = await import('data:text/javascript;base64,' + Buffer.from(nativeSource).toString('base64'));
const descriptors = Object.fromEntries(['navigator', 'window', 'location'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const setGlobal = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
try {
  setGlobal('window', { isSecureContext: true }); setGlobal('location', location);
  let shared;
  setGlobal('navigator', { share: async value => { shared = value; }, canShare: () => true });
  const result = await shareMedia({ id, url_viewer: location.origin + '/pictures/' + id + '/title?key=hidden#secret', title: 'Example\nTitle' });
  assert.equal(result.method, 'native'); assert.equal(shared.url, location.origin + '/image/' + id); assert.equal(shared.title, 'ExampleTitle');
  await assert.rejects(shareMedia({ id: 'invalid', url_viewer: '/image/' + id }), /分享链接无效/);
  groups.push('Device sharing uses a validated stable viewer identity across custom prefixes and drops link secrets');

  setGlobal('navigator', { share: async () => { const error = new Error('cancelled'); error.name = 'AbortError'; throw error; } });
  assert.equal((await shareMedia({ id })).cancelled, true);
  let copied;
  setGlobal('navigator', { share: async () => { throw new Error('policy'); }, clipboard: { writeText: async value => { copied = value; } } });
  assert.equal((await shareMedia({ id })).method, 'clipboard'); assert.equal(copied, location.origin + '/image/' + id);
  groups.push('Native cancellation remains quiet and device policy failures retain the copy-link fallback');
} finally {
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
}

const report = { ok: true, format: 'pro-main-ui-helpers-v1', groups, group_count: groups.length,
  actual_provider_network: false, real_device_share_sheet_verified: false, production_modified: false };
const destination = process.env.QA_OUTPUT_DIR ? pathToFileURL(resolve(process.env.QA_OUTPUT_DIR, 'report.json')) : new URL('../../evidence/validation/phase9/pro-main-ui-report.json', import.meta.url);
await fs.mkdir(new URL('./', destination), { recursive: true });
await fs.writeFile(destination, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
