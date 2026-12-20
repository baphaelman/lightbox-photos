// Lightbox Phone Service Worker: offline app shell + automatic media caching.
const SHELL_CACHE = 'lightbox-shell-{{V}}';
const MEDIA_CACHE = 'lightbox-media-v1';
const SHELL_URLS = [
  './',
  './index.html',
  './phone.css?v={{V}}',
  './phone.js?v={{V}}',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(c => c.addAll(SHELL_URLS).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  // Drop older copies of the app only once this one is complete, so the app can always open offline.
  event.waitUntil(
    caches.open(SHELL_CACHE).then(c => c.match('./index.html')).then(complete => complete && caches.keys().then(keys =>
      Promise.all(keys.filter(k => k.startsWith('lightbox-shell-') && k !== SHELL_CACHE).map(k => caches.delete(k)))
    )).then(() => self.clients.claim())
  );
});

// Cloudflare's sign-in answers with a redirect (or a refusal) instead of the file asked for.
const signInNeeded = res => res.type === 'opaqueredirect' || res.status === 401 || res.status === 403;

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept sync/upload API calls
  if (url.pathname.includes('/api/')) return;
  // Signing in: let the browser go to Cloudflare's sign-in page, which brings it back here afterwards
  if (req.mode === 'navigate' && url.searchParams.has('signin')) return;

  // Immutable media assets: cache-first, populate cache on miss
  if (/\/(t|w|u|v)\//.test(url.pathname)) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async cache => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      })
    );
    return;
  }

  // library.json: network-first, fall back to cached copy when offline
  if (url.pathname.endsWith('/library.json')) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async cache => {
        try {
          const res = await fetch(req, { cache: 'no-cache' });
          if (res.ok) {
            cache.put(req, res.clone()).catch(() => {});
            return res;
          }
          return (await cache.match(req)) || res;
        } catch {
          const hit = await cache.match(req);
          if (hit) return hit;
          return new Response('{"offline":true}', { status: 503, headers: { 'content-type': 'application/json' } });
        }
      })
    );
    return;
  }

  // App shell: network first, the saved copy when offline. When the sign-in has run out, the saved copy too:
  // the app opens as usual and its sync button offers to sign in (edits wait on the phone meanwhile).
  event.respondWith(
    caches.open(SHELL_CACHE).then(async cache => {
      const hit = await caches.match(req) || (req.mode === 'navigate' ? await caches.match('./index.html') : undefined);
      try {
        const res = await fetch(req);
        if (res.ok) {
          cache.put(req, res.clone()).catch(() => {});
          return res;
        }
        if (hit && (signInNeeded(res) || res.type === 'opaque' || !res.ok)) return hit;
        return res;
      } catch {
        return hit || new Response('Offline', { status: 503 });
      }
    })
  );
});
