// PageNest Gallery Service Worker — strictly isolated immutable asset cache + Web Share Target handoff.
// Security invariant: NEVER cache /api/*, /media/*, /s/*, /profile-media/*, or authenticated HTML documents.

const STATIC_CACHE = 'pagenest-static-v1';
const SHARE_CACHE = 'pagenest-share-target-v1';
const SHARE_META_PATH = '/__pagenest_share_target_meta__';
const SHARE_FILE_PREFIX = '/__pagenest_share_target_file__/';

const IMMUTABLE_RELEASE_RE = /^\/assets\/releases\/[a-f0-9]{64}\/[A-Za-z0-9_./-]+$/;
const STATIC_ROOT_ASSETS = new Set(['/manifest.webmanifest', '/assets/favicon.svg']);
const NEVER_CACHE_PREFIXES = ['/api/', '/media/', '/s/', '/profile-media/', '/brand-assets/'];

function isNeverCachePath(pathname) {
  return NEVER_CACHE_PREFIXES.some((prefix) => pathname === prefix.slice(0, -1) || pathname.startsWith(prefix));
}

function isCacheableStaticAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (isNeverCachePath(url.pathname)) return false;
  return IMMUTABLE_RELEASE_RE.test(url.pathname) || STATIC_ROOT_ASSETS.has(url.pathname);
}

function isSafeToStore(response) {
  if (!response || !response.ok || response.type !== 'basic') return false;
  if (response.headers.has('Set-Cookie')) return false;
  const cc = (response.headers.get('Cache-Control') || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private')) return false;
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => cache.addAll([...STATIC_ROOT_ASSETS]))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== STATIC_CACHE && key !== SHARE_CACHE)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const collected = [];
    for (const [key, value] of formData.entries()) {
      if (key === 'files' || key === 'files[]' || key === 'file' || (typeof File !== 'undefined' && value instanceof File)) {
        if (value && typeof value.arrayBuffer === 'function' && value.size > 0) {
          collected.push(value);
        }
      }
    }

    const cache = await caches.open(SHARE_CACHE);
    const existingKeys = await cache.keys();
    await Promise.all(existingKeys.map((req) => cache.delete(req)));

    const fileEntries = [];
    for (let i = 0; i < collected.length; i += 1) {
      const file = collected[i];
      const storagePath = `${SHARE_FILE_PREFIX}${i}`;
      const name = typeof file.name === 'string' && file.name ? file.name : `shared-${i + 1}`;
      const type = typeof file.type === 'string' && file.type ? file.type : 'application/octet-stream';
      await cache.put(
        new Request(new URL(storagePath, self.location.origin).href),
        new Response(file, {
          headers: {
            'Content-Type': type,
            'X-Share-Filename': encodeURIComponent(name),
          },
        }),
      );
      fileEntries.push({
        path: storagePath,
        name,
        type,
        size: Number(file.size) || 0,
        lastModified: Number(file.lastModified) || Date.now(),
      });
    }

    const meta = {
      createdAt: Date.now(),
      title: typeof formData.get('title') === 'string' ? formData.get('title') : '',
      text: typeof formData.get('text') === 'string' ? formData.get('text') : '',
      url: typeof formData.get('url') === 'string' ? formData.get('url') : '',
      files: fileEntries,
    };
    await cache.put(
      new Request(new URL(SHARE_META_PATH, self.location.origin).href),
      new Response(JSON.stringify(meta), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    );
  } catch {
    // Always fall through to safe GET redirect without forwarding un-CSRF'd POST to backend.
  }
  return Response.redirect(new URL('/upload?shared=1', self.location.origin).href, 303);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Intercept Web Share Target POST /upload and hand off safely via CacheStorage + 303 GET.
  if (request.method === 'POST' && url.origin === self.location.origin && url.pathname === '/upload') {
    event.respondWith(handleShareTarget(request));
    return;
  }

  // Never intercept non-GET, cross-origin, navigation HTML documents, or private/API/media routes.
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' || request.destination === 'document') return;
  if (isNeverCachePath(url.pathname)) return;
  if (!isCacheableStaticAsset(url)) return;

  if (IMMUTABLE_RELEASE_RE.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      const networkResponse = await fetch(request);
      if (isSafeToStore(networkResponse)) {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })());
    return;
  }

  // Manifest and SVG icon use network-first with safe cache fallback.
  event.respondWith((async () => {
    const cache = await caches.open(STATIC_CACHE);
    try {
      const networkResponse = await fetch(request);
      if (isSafeToStore(networkResponse)) {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    } catch {
      const cached = await cache.match(request);
      if (cached) return cached;
      throw new Error('Static asset unavailable offline');
    }
  })());
});
