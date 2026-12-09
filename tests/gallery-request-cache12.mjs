import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const modulePath = new URL('../public/assets/gallery-request-cache.js', import.meta.url);
const source = await readFile(modulePath, 'utf8');
const { createRequestCache, isCacheableRead } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const aborted = p => assert.rejects(p, error => error.name === 'AbortError');
let checks = 0;
async function group(name, fn) { await fn(); checks++; }

await group('Only read endpoints are admitted; auth/security/key material never enters the cache', async () => {
  for (const path of ['/api/images', '/api/images?page=2&scope=mine', '/api/images/' + 'a'.repeat(20),
    '/api/albums/' + 'b'.repeat(20), '/api/users/fixture_user', '/api/library', '/api/search?type=images&q=synthetic']) assert.equal(isCacheableRead(path), true);
  for (const path of ['/api/session', '/api/features', '/api/account', '/api/keys', '/api/management',
    '/api/images/bulk', '/api/images/from-url', '/api/albums/' + 'a'.repeat(20) + '/unlock',
    '/api/search/keys', '//elsewhere/api/images', 'https://elsewhere/api/images', '/api/images#private', '/api\\images']) assert.equal(isCacheableRead(path), false);
  const cache = createRequestCache(); let calls = 0;
  await cache.load('/api/session', async () => ({ csrf: String(++calls) }));
  await cache.load('/api/session', async () => ({ csrf: String(++calls) }));
  assert.equal(calls, 2); assert.equal(cache.stats().entries, 0);
});

await group('Repeated reads are cloned, expire, and can explicitly bypass', async () => {
  let clock = 0, calls = 0;
  const cache = createRequestCache({ ttl: 10000, now: () => clock });
  const load = () => cache.load('/api/images', async () => ({ items: [{ title: 'Synthetic ' + ++calls }] }));
  const a = await load(); a.items[0].title = 'changed by caller';
  assert.equal((await load()).items[0].title, 'Synthetic 1'); assert.equal(calls, 1);
  clock = 10000; assert.equal((await load()).items[0].title, 'Synthetic 2');
  await cache.load('/api/images', async () => ({ fresh: ++calls }), { bypass: true });
  assert.equal(calls, 3); assert.equal(cache.stats().entries, 0);
  assert.equal((await load()).items[0].title, 'Synthetic 4');
  const gate = deferred();
  const slow = cache.load('/api/albums', () => gate.promise); await tick();
  assert.deepEqual(await cache.load('/api/albums', async () => ({ fresh: true }), { bypass: true }), { fresh: true });
  gate.resolve({ old: true }); await slow; assert.equal(cache.stats().entries, 1); // Only /api/images remains.
  assert.deepEqual(await cache.load('/api/albums', async () => ({ next: true })), { next: true });
});

await group('Concurrent consumers share one fetch, while cancelling one leaves the others alive', async () => {
  const cache = createRequestCache(), gate = deferred(), first = new AbortController(), second = new AbortController();
  let calls = 0, upstream;
  const loader = signal => { calls++; upstream = signal; return gate.promise; };
  const a = cache.load('/api/images?page=1', loader, { signal: first.signal });
  const b = cache.load('/api/images?page=1', loader, { signal: second.signal });
  await tick(); assert.equal(calls, 1);
  const refusal = aborted(a); first.abort(); await refusal;
  assert.equal(upstream.aborted, false); gate.resolve({ items: [{ id: 'synthetic' }] });
  assert.equal((await b).items[0].id, 'synthetic');
  assert.equal(cache.stats().deduplicated, 1); assert.equal(cache.stats().entries, 1);
});

await group('Cancelling all subscribers cancels upstream, and a late ignored-abort result cannot be reused', async () => {
  const cache = createRequestCache(), gate = deferred(), ctrl = new AbortController(); let upstream;
  const response = cache.load('/api/albums', signal => { upstream = signal; return gate.promise; }, { signal: ctrl.signal });
  await tick(); const refusal = aborted(response); ctrl.abort(); await refusal;
  assert.equal(upstream.aborted, true); assert.equal(cache.stats().pending, 0);
  gate.resolve({ stale: true }); await tick(); assert.equal(cache.stats().entries, 0);
  assert.deepEqual(await cache.load('/api/albums', async () => ({ fresh: true })), { fresh: true });
});

await group('Mutation invalidation and identity changes cancel pending reads and prevent stale refill', async () => {
  const cache = createRequestCache(), gate = deferred();
  cache.setScope('synthetic-user-a:member:csrf-a');
  await cache.load('/api/images', async () => ({ private: 'a' }));
  cache.setScope('synthetic-user-b:member:csrf-b'); assert.equal(cache.stats().entries, 0);
  const old = cache.load('/api/albums', () => gate.promise); await tick();
  const refusal = aborted(old); cache.invalidate(); await refusal;
  const fresh = cache.load('/api/albums', async () => ({ private: 'b' }));
  gate.resolve({ private: 'a' }); await tick(); assert.deepEqual(await fresh, { private: 'b' });
  assert.deepEqual(await cache.load('/api/albums', () => { throw new Error('Should be cached'); }), { private: 'b' });
  cache.setScope('synthetic-user-b:member:csrf-b'); assert.equal(cache.stats().entries, 1);
  cache.setScope('anonymous'); assert.equal(cache.stats().entries, 0);
});

await group('Failures are never cached and each concurrent reader gets its own response copy', async () => {
  const cache = createRequestCache(); let attempts = 0;
  const loader = async () => { attempts++; throw new Error('Synthetic failure'); };
  await assert.rejects(cache.load('/api/images', loader)); await assert.rejects(cache.load('/api/images', loader));
  assert.equal(attempts, 2); assert.equal(cache.stats().entries, 0);
  const gate = deferred(), a = cache.load('/api/images', () => gate.promise), b = cache.load('/api/images', () => gate.promise);
  gate.resolve({ items: [{ title: 'Original' }] }); const left = await a, right = await b;
  left.items[0].title = 'Changed'; assert.equal(right.items[0].title, 'Original');
});

await group('Identity changes also fence cached microtasks and explicit bypass results', async () => {
  const cache = createRequestCache(); cache.setScope('account-a');
  await cache.load('/api/images', async () => ({ private: 'a' }));
  const hit = cache.load('/api/images', () => { throw new Error('Should not fetch'); });
  const hitRefusal = aborted(hit); cache.setScope('account-b'); await hitRefusal;
  const gate = deferred();
  const bypass = cache.load('/api/images', () => gate.promise, { bypass: true }); await tick();
  const bypassRefusal = aborted(bypass); cache.setScope('anonymous'); gate.resolve({ private: 'b' }); await bypassRefusal;
  assert.equal(cache.stats().entries, 0);
});

await group('LRU count, memory budget and individual response size remain bounded', async () => {
  const cache = createRequestCache({ maxEntries: 2, maxBytes: 512, maxEntryBytes: 256 });
  for (let i = 1; i <= 3; i++) await cache.load('/api/images?page=' + i, async () => ({ page: i }));
  assert.equal(cache.stats().entries, 2);
  let calls = 0; await cache.load('/api/images?page=1', async () => ({ page: ++calls })); assert.equal(calls, 1);
  await cache.load('/api/images?page=large', async () => ({ blob: 'x'.repeat(200) })); assert.ok(cache.stats().entries <= 2);
  assert.ok(cache.stats().bytes <= 512);
  const total = createRequestCache({ maxEntries: 64, maxBytes: 240, maxEntryBytes: 240 });
  for (let i = 1; i <= 20; i++) await total.load('/api/images?page=' + i, async () => ({ value: 'x'.repeat(30) }));
  assert.ok(total.stats().bytes <= 240); assert.ok(total.stats().entries < 20);
  assert.equal(/localStorage|sessionStorage|indexedDB/.test(source), false);
});

console.log(JSON.stringify({ ok: true, format: 'gallery-memory-read-cache12-v1', groups: checks,
  synthetic_only: true, network_requests: 0, persistent_browser_storage_used: false }));
