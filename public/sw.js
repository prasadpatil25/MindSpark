/* MindSpark service worker - offline access to the app shell.
 *
 * Deliberately conservative. A service worker that caches too eagerly is
 * worse than none at all: it can pin users to a stale build that no reload
 * fixes. The rules here are:
 *
 *   - HTML is network-first, so a deploy is picked up on the next load and
 *     the cached copy is only a fallback when offline.
 *   - App CODE (js/css) is network-first, same as HTML. This project has no
 *     build step and no content hashing in filenames, so app.js keeps the
 *     same URL forever. Serving it cache-first pinned every browser that had
 *     loaded the app once to that exact build - no reload fixed it, and only
 *     a manual CACHE bump would have released it. That is not a theoretical
 *     risk: it silently shipped a stale app.js and made a deployed bug fix
 *     look like it had not worked.
 *   - Bundled DATA (json) is network-first for the same reason. quotes.json,
 *     quote-providers.json, words.json and word-providers.json have fixed URLs too,
 *     so serving them cache-first pinned every client to whatever shipped the day it first
 *     loaded them - the same trap as app.js, one size down.
 *   - Only genuinely immutable assets (the app icons, the donation QR) stay
 *     cache-first. Every other asset - animation art, stickers, images - is
 *     network-first too: it used to fall into the cache-first branch and stay
 *     whatever version a client first saw, forever.
 *   - /api/* and cross-origin requests are never touched. Map data lives in
 *     SQLite or the user's own GitHub repo; serving a stale copy of it would
 *     be actively harmful, not merely unhelpful.
 *   - Only GET is handled. Anything else falls through to the network.
 *   - Network-first waits NETWORK_WAIT_MS at most when a cached copy exists. On
 *     a connection that is up but barely moving, a fetch can hang for a minute
 *     before it fails, and the app sat on a blank page all that time. After the
 *     wait the cached copy is served, and the fetch carries on in the
 *     background to refresh the cache for next time. With nothing cached there
 *     is nothing better to offer, so it waits for the network as before.
 */
const CACHE = 'mindspark-shell-v5';   // bumped: v4 kept a copy of index.html per ?map= link; v3 held an index.html with inline scripts; v2 had stale CSP, v1 could pin clients to a stale app.js
// The app's own path prefix ('/' at the root, '/MindSpark/' on GitHub Pages,
// '/mindspark/' behind a reverse proxy). The API and health probe live under
// it, and the app resolves them the same way (appUrl() in app.js).
const BASE = (() => { try { return new URL('./', self.location.href).pathname; } catch { return '/'; } })();

const NETWORK_WAIT_MS = 4000;

const SHELL = [
  './',
  './index.html',
  './app.js',
  './templates.js',
  './boot.js',
  './sw-register.js',
  './styles.css',
  './quotes.json',
  './quote-providers.json',
  './words.json',
  './word-providers.json',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', event => {
  // addAll() is atomic - one 404 discards the whole cache. Fetch each entry
  // individually so a single missing optional asset can't block install.
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async url => {
      try {
        const res = await fetch(url, { cache: 'reload' });
        if (res.ok) await cache.put(url, res);
      } catch { /* offline at install time; fetched on demand later */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.map(n => (n !== CACHE && n.startsWith('mindspark-') ? caches.delete(n) : null)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;   // fonts, avatars, GitHub API
  if (url.pathname.startsWith(BASE + 'api/')) return; // never serve stale map data
  if (url.pathname === BASE + 'healthz') return;      // storage-mode probe must be live

  const isHTML = request.mode === 'navigate' ||
    (request.headers.get('accept') || '').includes('text/html');
  // Treat app code AND bundled data like HTML: both change on deploy and their
  // URLs never do. `json` belongs here because same-origin .json is shipped data
  // (quotes, demo map) - never a user's map, which lives behind /api/ or on the
  // GitHub API, both excluded above. `html` is here too so the network-first
  // rule holds however the request is made: isHTML above only catches a
  // navigation or an explicit Accept: text/html, so a plain fetch('./index.html')
  // would otherwise fall through to the cache-first branch below.
  const isAppCode = /\.(?:html|js|mjs|css|json|webmanifest)$/.test(url.pathname);
  // Files that never change in place. Anything not named here is treated like
  // code: fetched fresh, the cache only an offline fallback.
  const isImmutable = /\/(?:icon-[\w-]+|upi-qr)\.png$/.test(url.pathname);

  if (isHTML || isAppCode || !isImmutable) {
    // A page is the same file whatever its query says, so a navigation is
    // cached without it: every ?map=<id> link opened used to keep its own copy
    // of index.html, and that cache only grew.
    const key = request.mode === 'navigate' ? url.origin + url.pathname : request;
    // The refresh of the cache may outlive the answer (the cached copy won the
    // race), so the worker is kept alive until it is stored.
    let stored;
    event.waitUntil(new Promise(r => { stored = r; }));
    // Network-first: always prefer a fresh shell, fall back when offline.
    event.respondWith((async () => {
      const net = fetch(request).then(res => {
        stored(res.ok ? storeFresh(key, res.clone()) : null);
        return res;
      }, e => { stored(null); throw e; });
      try {
        return await raceCache(net, key);
      } catch {
        const hit = await caches.match(key);
        if (hit) return hit;
        // Only fall back to the shell for navigations - returning index.html
        // in place of a missing .js would be worse than a clean failure.
        if (isHTML) {
          return (await caches.match('./index.html')) ||
            new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
        }
        return new Response('', { status: 504 });
      }
    })());
    return;
  }

  // Immutable assets only (icons, the QR): cache-first is safe because their
  // contents never change without the filename changing.
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const res = await fetch(request);
      if (res.ok) (await caches.open(CACHE)).put(request, res.clone());
      return res;
    } catch {
      return new Response('', { status: 504 });
    }
  })());
});

// Store a fresh response unless the cache already holds that very version.
// The browser revalidates with the server's validator and hands back its own
// cached bytes on a 304, so on most loads nothing changed; writing ~700 KB of
// app.js (and the rest of the shell) into Cache Storage again each time was
// pure disk work. Without a validator to compare, it is stored.
async function storeFresh(key, res) {
  try {
    const tag = res.headers.get('ETag') || res.headers.get('Last-Modified');
    if (tag) {
      const old = await caches.match(key);
      if (old && (old.headers.get('ETag') || old.headers.get('Last-Modified')) === tag) return;
    }
    await (await caches.open(CACHE)).put(key, res);
  } catch { /* a cache write is best effort: the network answer was already given */ }
}

// The network's answer, unless it takes longer than NETWORK_WAIT_MS and the
// cache holds a copy: then that copy. A failed fetch rejects, as fetch does.
async function raceCache(net, request) {
  let timer;
  const slow = new Promise(resolve => { timer = setTimeout(resolve, NETWORK_WAIT_MS); })
    .then(() => caches.match(request))
    .then(hit => hit || net);                 // nothing cached: keep waiting for the network
  try {
    return await Promise.race([net, slow]);
  } finally {
    clearTimeout(timer);
    net.catch(() => {});                      // a late failure after the cache answered is not an error
  }
}
