// Small, session-scoped read cache. Responses never leave this page's memory.
const READ_PATH = /^\/api\/(?:images(?:\/[a-f0-9]{20})?|albums(?:\/[a-f0-9]{20})?|users\/[A-Za-z0-9_-]{3,32}|library|search|timeline)$/;

export function isCacheableRead(path) {
  return typeof path === 'string' && path.length <= 4096 && !/[\\#\u0000-\u001f\u007f]/.test(path)
    && READ_PATH.test(path.split('?', 1)[0]);
}

function cancelled() {
  return new DOMException('The request was cancelled.', 'AbortError');
}

/** loader receives a cache-owned AbortSignal and resolves only successful JSON. */
export function createRequestCache({ ttl = 10000, maxEntries = 64, maxBytes = 4 * 1024 * 1024,
  maxEntryBytes = 128 * 1024, now = () => performance.now() } = {}) {
  if (![ttl, maxEntries, maxBytes, maxEntryBytes].every(Number.isSafeInteger)
    || ttl < 0 || maxEntries < 1 || maxBytes < 1 || maxEntryBytes < 1 || typeof now !== 'function') {
    throw new TypeError('Invalid read cache limits.');
  }
  const values = new Map(), pending = new Map();
  let scope = '', generation = 0, bytes = 0;
  const counters = { hits: 0, misses: 0, deduplicated: 0, invalidations: 0 };

  function forget(key) {
    const previous = values.get(key);
    if (previous) { bytes -= previous.bytes; values.delete(key); }
  }
  function trim() {
    const current = now();
    for (const [key, entry] of values) if (entry.expires <= current) forget(key);
    while (values.size > maxEntries || bytes > maxBytes) forget(values.keys().next().value);
  }
  function put(key, text) {
    // JS strings use up to two bytes per UTF-16 unit. Keeping serialized JSON
    // also prevents callers mutating one another's cached response objects.
    const size = text.length * 2;
    if (!ttl || size > maxEntryBytes || size > maxBytes) return;
    forget(key); values.set(key, { text, bytes: size, expires: now() + ttl }); bytes += size; trim();
  }
  function finish(entry, consumer, success, result) {
    if (!entry.consumers.delete(consumer)) return;
    consumer.signal?.removeEventListener('abort', consumer.abort);
    if (!success) consumer.reject(result);
    else {
      try { consumer.resolve(JSON.parse(result)); }
      catch (error) { consumer.reject(error); }
    }
  }
  function invalidate() {
    generation++; counters.invalidations++;
    values.clear(); bytes = 0;
    for (const entry of pending.values()) {
      entry.controller.abort();
      for (const consumer of [...entry.consumers]) finish(entry, consumer, false, cancelled());
    }
    pending.clear();
  }
  function subscribe(entry, signal) {
    return new Promise((resolve, reject) => {
      const consumer = { resolve, reject, signal, abort: null };
      consumer.abort = () => {
        finish(entry, consumer, false, cancelled());
        if (!entry.consumers.size) {
          if (pending.get(entry.key) === entry) pending.delete(entry.key);
          entry.controller.abort();
        }
      };
      entry.consumers.add(consumer);
      if (signal?.aborted) consumer.abort();
      else signal?.addEventListener('abort', consumer.abort, { once: true });
    });
  }
  function start(entry, loader) {
    Promise.resolve().then(() => {
      if (entry.controller.signal.aborted) throw cancelled();
      return loader(entry.controller.signal);
    }).then(value => {
      const text = JSON.stringify(value);
      if (typeof text !== 'string') throw new TypeError('A cached request must return JSON.');
      if (pending.get(entry.key) === entry) pending.delete(entry.key);
      if (entry.cacheable && entry.generation === generation && !entry.controller.signal.aborted) put(entry.key, text);
      for (const consumer of [...entry.consumers]) finish(entry, consumer, true, text);
    }).catch(error => {
      if (pending.get(entry.key) === entry) pending.delete(entry.key);
      for (const consumer of [...entry.consumers]) finish(entry, consumer, false, error);
    });
  }

  return {
    setScope(next) {
      if (typeof next !== 'string') throw new TypeError('Read cache scope must be a string.');
      if (next !== scope) { scope = next; invalidate(); }
    },
    invalidate,
    load(path, loader, { signal, bypass = false } = {}) {
      if (typeof loader !== 'function') return Promise.reject(new TypeError('A request loader is required.'));
      if (signal?.aborted) return Promise.reject(cancelled());
      const cacheable = isCacheableRead(path), requestedGeneration = generation;
      if (bypass && cacheable) {
        // An explicit fresh read must not leave an older cached representation
        // behind, or let an already-running read repopulate it afterwards.
        forget(path);
        const existing = pending.get(path); if (existing) existing.cacheable = false;
      }
      if (bypass || !cacheable) return Promise.resolve().then(() => {
        if (signal?.aborted || (cacheable && requestedGeneration !== generation)) throw cancelled();
        return loader(signal);
      }).then(value => {
        if (signal?.aborted || (cacheable && requestedGeneration !== generation)) throw cancelled();
        return value;
      });
      trim();
      const value = values.get(path);
      if (value) {
        counters.hits++; values.delete(path); values.set(path, value);
        return Promise.resolve().then(() => {
          if (signal?.aborted || requestedGeneration !== generation) throw cancelled();
          return JSON.parse(value.text);
        });
      }
      const existing = pending.get(path);
      if (existing) { counters.deduplicated++; return subscribe(existing, signal); }
      counters.misses++;
      const entry = { key: path, controller: new AbortController(), consumers: new Set(), generation, cacheable: true };
      pending.set(path, entry);
      const result = subscribe(entry, signal);
      start(entry, loader);
      return result;
    },
    stats() { trim(); return { entries: values.size, pending: pending.size, bytes, ...counters }; },
  };
}
