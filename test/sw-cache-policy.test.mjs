// public/sw.js decides, per request, whether a cached copy may win over the
// network. Getting that wrong does not throw - it silently pins clients to a
// stale build, which this project has already shipped once (see the header of
// sw.js). So the policy is asserted here behaviourally rather than by reading
// the regex: each case is driven through the REAL fetch handler with both a
// cache hit AND a live network available, and the test asks which one came back.
//
// Like the other tests here, this reads the shipped file rather than a copy, so
// editing the routing rules fails loudly instead of passing against a stale one.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const SW = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js');
// A real FetchEvent has waitUntil(); the events built below mostly name only
// respondWith, so the listener is given one that records what it was handed.
const withWaitUntil = fn => ev => fn(ev && !ev.waitUntil ? { ...ev, waitUntil: p => { (ev.kept ||= []).push(p); } } : ev);
const ORIGIN = 'https://mindspark.test';

/** Evaluate sw.js against stub globals and hand back its listeners. */
function loadWorker(location = { origin: ORIGIN }, { fetch: netFetch, setTimeout: st = setTimeout } = {}) {
  const listeners = {};
  const cacheStore = new Map();
  const puts = [];
  const sandbox = {
    URL, Response, console, setTimeout: st, clearTimeout,
    self: {
      addEventListener: (type, fn) => { listeners[type] = withWaitUntil(fn); },
      location,
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async () => ({ put: async (req, res) => { puts.push(keyOf(req)); cacheStore.set(keyOf(req), res); } }),
      match: async (req) => cacheStore.get(keyOf(req)),
      keys: async () => [],
      delete: async () => true,
    },
    fetch: netFetch || (async () => new Response('NETWORK', { status: 200 })),
  };
  const keyOf = (req) => (typeof req === 'string' ? new URL(req, ORIGIN).href : req.url);
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(SW, 'utf8'), sandbox);
  return { listeners, cacheStore, keyOf, puts };
}

/**
 * Ask the worker what it does for `path` when a cached copy already exists and
 * the network is also up. Returns 'NETWORK', 'CACHED', or 'passthrough' when the
 * handler declines to answer at all (browser goes to the network on its own).
 */
async function resolve(path, { navigate = false, accept = '', location } = {}) {
  const { listeners, cacheStore } = loadWorker(location);
  const url = new URL(path, ORIGIN).href;
  cacheStore.set(url, new Response('CACHED', { status: 200 }));

  const request = {
    method: 'GET', url,
    mode: navigate ? 'navigate' : 'cors',
    headers: { get: (h) => (h.toLowerCase() === 'accept' ? accept : null) },
    clone() { return this; },
  };

  let responded = null;
  listeners.fetch({ request, respondWith: (p) => { responded = p; } });
  if (responded === null) return 'passthrough';
  return (await (await responded).text());
}

describe('service worker caching policy', () => {
  describe('network-first - fixed URL, contents change on every deploy', () => {
    for (const p of ['/index.html', '/app.js', '/templates.js', '/styles.css', '/manifest.webmanifest']) {
      test(`${p} prefers the network over a cached copy`, async () => {
        assert.equal(await resolve(p), 'NETWORK');
      });
    }

    // The reason this file exists. These are shipped DATA with fixed URLs, so
    // cache-first pinned them to whatever was current when a client first
    // loaded - the same trap as app.js, one size down.
    for (const p of ['/quotes.json', '/quote-providers.json', '/words.json', '/word-providers.json', '/demo-map.json']) {
      test(`${p} prefers the network (bundled data, not an immutable asset)`, async () => {
        assert.equal(await resolve(p), 'NETWORK');
      });
    }

    // Everything else that is not a fixed-forever file: animation art and
    // stickers used to be cache-first and so never updated for a client.
    for (const p of ['/animations/stickers/spark.svg', '/animations/plumber-octo.jpg', '/export_check.png']) {
      test(`${p} prefers the network (not an immutable asset)`, async () => {
        assert.equal(await resolve(p), 'NETWORK');
      });
    }

    test('a navigation prefers the network', async () => {
      assert.equal(await resolve('/', { navigate: true }), 'NETWORK');
    });

    test('an Accept: text/html request prefers the network', async () => {
      assert.equal(await resolve('/some/route', { accept: 'text/html' }), 'NETWORK');
    });
  });

  describe('cache-first - only where the filename changes with the contents', () => {
    for (const p of ['/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/upi-qr.png']) {
      test(`${p} may be served from cache`, async () => {
        assert.equal(await resolve(p), 'CACHED');
      });
    }
  });

  describe('never touched', () => {
    test('/api/* is passed through - a stale map is worse than none', async () => {
      assert.equal(await resolve('/api/maps'), 'passthrough');
    });

    test('/healthz is passed through so the storage-mode probe stays live', async () => {
      assert.equal(await resolve('/healthz'), 'passthrough');
    });

    // The app can be served from a sub-path (GitHub Pages at /MindSpark/, a
    // reverse proxy at /mindspark/). The API and the probe live under that
    // prefix, and the worker has to recognise them there, not only at the root.
    test('the API and the probe are recognised under the sub-path the worker is served from', async () => {
      const location = { origin: ORIGIN, href: ORIGIN + '/MindSpark/sw.js' };
      assert.equal(await resolve('/MindSpark/api/maps', { location }), 'passthrough');
      assert.equal(await resolve('/MindSpark/healthz', { location }), 'passthrough');
      assert.equal(await resolve('/MindSpark/app.js', { location }), 'NETWORK', 'app code is still network-first');
    });

    test('cross-origin requests are passed through', async () => {
      const { listeners } = loadWorker();
      let responded = null;
      listeners.fetch({
        request: {
          method: 'GET', url: 'https://api.github.com/user', mode: 'cors',
          headers: { get: () => null }, clone() { return this; },
        },
        respondWith: (p) => { responded = p; },
      });
      assert.equal(responded, null);
    });

    test('non-GET is passed through', async () => {
      const { listeners } = loadWorker();
      let responded = null;
      listeners.fetch({
        request: {
          method: 'POST', url: `${ORIGIN}/app.js`, mode: 'cors',
          headers: { get: () => null }, clone() { return this; },
        },
        respondWith: (p) => { responded = p; },
      });
      assert.equal(responded, null);
    });
  });

  describe('offline', () => {
    test('falls back to the cached copy when the network is down', async () => {
      const { listeners, cacheStore } = loadWorker();
      const url = `${ORIGIN}/app.js`;
      cacheStore.set(url, new Response('CACHED', { status: 200 }));
      // re-evaluate with a failing network
      const ctx = loadWorker();
      ctx.cacheStore.set(url, new Response('CACHED', { status: 200 }));
      // swap fetch for one that throws, the way an offline browser behaves
      let responded = null;
      const request = {
        method: 'GET', url, mode: 'cors',
        headers: { get: () => null }, clone() { return this; },
      };
      // rebuild a worker whose fetch rejects
      const offline = loadWorkerOffline();
      offline.cacheStore.set(url, new Response('CACHED', { status: 200 }));
      offline.listeners.fetch({ request, respondWith: (p) => { responded = p; } });
      assert.equal(await (await responded).text(), 'CACHED');
      assert.ok(listeners.fetch && ctx.listeners.fetch);
    });
  });
});

/** Same as loadWorker(), but the network is down. */
function loadWorkerOffline() {
  const listeners = {};
  const cacheStore = new Map();
  const keyOf = (req) => (typeof req === 'string' ? new URL(req, ORIGIN).href : req.url);
  const sandbox = {
    URL, Response, console, setTimeout, clearTimeout,
    self: {
      addEventListener: (type, fn) => { listeners[type] = withWaitUntil(fn); },
      location: { origin: ORIGIN },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async () => ({ put: async () => {} }),
      match: async (req) => cacheStore.get(keyOf(req)),
      keys: async () => [],
      delete: async () => true,
    },
    fetch: async () => { throw new TypeError('Failed to fetch'); },
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(SW, 'utf8'), sandbox);
  return { listeners, cacheStore };
}

// Network-first used to wait for the network however long it took. On a
// connection that is up but barely moving, a fetch can hang for a minute
// before failing, and the app sat on a blank page. Now a cached copy is served
// after NETWORK_WAIT_MS, and with nothing cached the network is still awaited.
describe('a slow network does not hold the page hostage', () => {
  const never = () => new Promise(() => {});
  const now = fn => { setImmediate(fn); return 1; };      // the wait runs out at once
  async function ask(path, { cached, fetch, timers = now }) {
    const { listeners, cacheStore } = loadWorker(undefined, { fetch, setTimeout: timers });
    const url = new URL(path, ORIGIN).href;
    if (cached) cacheStore.set(url, new Response('CACHED', { status: 200 }));
    let responded = null;
    listeners.fetch({ request: { method: 'GET', url, mode: 'cors', headers: { get: () => null }, clone() { return this; } },
      respondWith: p => { responded = p; } });
    return (await responded).text();
  }
  test('a hanging fetch gives way to the cached copy', async () => {
    assert.equal(await ask('/app.js', { cached: true, fetch: never }), 'CACHED');
  });
  test('with nothing cached, the network is still awaited', async () => {
    const late = () => new Promise(r => setTimeout(() => r(new Response('NETWORK', { status: 200 })), 20));
    assert.equal(await ask('/app.js', { cached: false, fetch: late }), 'NETWORK');
  });
  test('a network that answers in time still wins over the cache', async () => {
    assert.equal(await ask('/app.js', { cached: true, fetch: async () => new Response('NETWORK', { status: 200 }), timers: () => 1 }), 'NETWORK');
  });
  test('a failed fetch still falls back to the cache at once', async () => {
    assert.equal(await ask('/app.js', { cached: true, fetch: async () => { throw new TypeError('offline'); }, timers: () => 1 }), 'CACHED');
  });
  test('the wait is a few seconds, not the browser\'s own timeout', () => {
    const m = /const NETWORK_WAIT_MS = (\d+);/.exec(readFileSync(SW, 'utf8'));
    assert.ok(m && +m[1] >= 2000 && +m[1] <= 8000, m && m[1]);
  });
});

// The worker used to write every response into Cache Storage on every load,
// unchanged or not, and kept one copy of index.html per ?map=<id> link (#93).
describe('what the worker writes to its cache', () => {
  const etagged = (body, tag) => new Response(body, { status: 200, headers: { ETag: tag } });
  async function load(path, { navigate = false, net, cached } = {}) {
    const w = loadWorker(undefined, { fetch: async () => net() });
    if (cached) w.cacheStore.set(cached[0], cached[1]);
    const url = new URL(path, ORIGIN).href;
    const ev = { request: { method: 'GET', url, mode: navigate ? 'navigate' : 'cors', headers: { get: () => null }, clone() { return this; } },
      respondWith: p => { ev.answer = p; } };
    w.listeners.fetch(ev);
    const body = await (await ev.answer).text();
    await Promise.all(ev.kept || []);
    return { ...w, body, ev };
  }
  test('an unchanged file (same ETag) is not written again', async () => {
    const w = await load('/app.js', { net: () => etagged('NEW', '"v1"'), cached: [ORIGIN + '/app.js', etagged('OLD', '"v1"')] });
    assert.equal(w.body, 'NEW');
    assert.deepEqual(w.puts, []);
  });
  test('a changed file is', async () => {
    const w = await load('/app.js', { net: () => etagged('NEW', '"v2"'), cached: [ORIGIN + '/app.js', etagged('OLD', '"v1"')] });
    assert.deepEqual(w.puts, [ORIGIN + '/app.js']);
  });
  test('a response without a validator is stored as before', async () => {
    const w = await load('/app.js', { net: () => new Response('NEW', { status: 200 }) });
    assert.deepEqual(w.puts, [ORIGIN + '/app.js']);
  });
  test('a navigation is cached under its path, without the query', async () => {
    const w = await load('/?map=abc123', { navigate: true, net: () => etagged('PAGE', '"p1"') });
    assert.deepEqual(w.puts, [ORIGIN + '/']);
  });
  test('offline, a link with any ?map= opens from that one copy', async () => {
    const { listeners, cacheStore } = loadWorkerOffline();
    cacheStore.set(ORIGIN + '/', new Response('PAGE', { status: 200 }));
    const ev = { request: { method: 'GET', url: ORIGIN + '/?map=other', mode: 'navigate', headers: { get: () => null }, clone() { return this; } },
      respondWith: p => { ev.answer = p; } };
    listeners.fetch(ev);
    assert.equal(await (await ev.answer).text(), 'PAGE');
  });
  test('when the cached copy wins the race, the worker is kept alive until the fresh one is stored', async () => {
    let arrive;
    const w = loadWorker(undefined, { fetch: () => new Promise(r => { arrive = r; }), setTimeout: fn => { setImmediate(fn); return 1; } });
    w.cacheStore.set(ORIGIN + '/app.js', new Response('CACHED', { status: 200 }));
    const ev = { request: { method: 'GET', url: ORIGIN + '/app.js', mode: 'cors', headers: { get: () => null }, clone() { return this; } },
      respondWith: p => { ev.answer = p; } };
    w.listeners.fetch(ev);
    assert.equal(await (await ev.answer).text(), 'CACHED');
    assert.equal(ev.kept.length, 1, 'waitUntil was given the refresh');
    let settled = false; ev.kept[0].then(() => { settled = true; });
    await new Promise(r => setImmediate(r));
    assert.equal(settled, false, 'still waiting for the network');
    arrive(new Response('NEW', { status: 200 }));
    await ev.kept[0];
    assert.deepEqual(w.puts, [ORIGIN + '/app.js']);
  });
});
