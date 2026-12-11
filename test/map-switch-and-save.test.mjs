// Three bugs in opening and saving maps:
//  - two quick clicks in the sidebar fetched two maps, and the slower reply
//    won, so the map on screen was not the one last clicked;
//  - ?map= went into an API URL and a repository path unchecked;
//  - "Save a copy" from a shared or live map dropped layoutParams, so a
//    tree-table preset's spacing reverted to the default;
//  - in server mode, a save from a tab that missed a change made elsewhere
//    (another tab, another person on the same server) overwrote it silently.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst } from './helpers/load-app-fns.mjs';

function loadMapHarness() {
  const pending = new Map();
  const gets = [];
  const title = { value: '' };
  const toasts = [];
  const Store = { get: id => { gets.push(id); return new Promise((res, rej) => pending.set(id, { res, rej })); } };
  const noop = () => {};
  const { loadMap } = loadFns(['loadMap', 'isSafeMapId'], {
    Store, toast: m => toasts.push(m), _loadSeq: 0, map: null, sel: null, history: [], hpos: 0, tabsEnabled: false,
    window: {}, view: { k: 1 }, userZoom: null, mdMode: false,
    $: () => title, leaveLiveForSwitch: () => true, endHistoryPreview: noop, exitSharedMode: noop,
    flushPendingSave: noop, sanitizeMapData: m => m, historySnapshot: () => ({}), updateUndo: noop, escapeHtml: s => s,
    balanceRootSides: noop, autoLayout: noop, render: noop, loadMapView: () => null, applyMapView: noop,
    recenter: noop, fit: noop, refreshList: noop, syncTextFromMap: noop, openMapInTab: noop,
  });
  const reply = (id, title) => { pending.get(id).res({ id, title, rootId: 'r', nodes: { r: { id: 'r' } } }); };
  return { loadMap, reply, title, gets, toasts, pending };
}
const tick = () => new Promise(r => setImmediate(r));

describe('switching maps', () => {
  test('the map last clicked is the one shown, whichever reply comes first', async () => {
    const h = loadMapHarness();
    const first = h.loadMap('aaa'), second = h.loadMap('bbb');
    h.reply('bbb', 'B');
    assert.equal(await second, true);
    h.reply('aaa', 'A');                                  // the slow, older reply
    assert.equal(await first, true, 'superseded counts as handled, so boot does not fall back to another map');
    assert.equal(h.title.value, 'B');
  });

  test('a superseded load that fails says nothing', async () => {
    const h = loadMapHarness();
    const first = h.loadMap('aaa'), second = h.loadMap('bbb');
    h.pending.get('aaa').rej(new Error('offline'));
    h.reply('bbb', 'B');
    await first; await second;
    assert.deepEqual(h.toasts, []);
    assert.equal(h.title.value, 'B');
  });

  test('an id that could leave its path or URL is refused before any request', async () => {
    const h = loadMapHarness();
    for (const bad of ['../_index', 'a/b', 'a\\b', '..', '.', 'x?y', 'x#y', '%2e%2e', '', 'a\u0000b', 'x'.repeat(121), null, 5])
      assert.equal(await h.loadMap(bad), false, String(bad));
    assert.deepEqual(h.gets, []);
  });

  test('ordinary ids, including repository file names, still open', async () => {
    const h = loadMapHarness();
    for (const id of ['k3j9x2a', 'my-map_2', 'Quarterly plan (v2)', 'notes.backup']) {
      const p = h.loadMap(id);
      await tick();
      h.reply(id, id);
      assert.equal(await p, true, id);
    }
  });
});

describe('an editable copy keeps the map\'s settings', () => {
  test('layoutParams is kept with the rest', async () => {
    const saved = [];
    const payload = { title: 'Plan', rootId: 'r', nodes: { r: { id: 'r' } }, layoutParams: { colGap: 64 },
      layoutConfig: { a: 1 }, styleConfig: { b: 2 }, lookConfig: { c: 3 }, themeConfig: { d: 4 } };
    const { consumePendingImport } = loadFns(['consumePendingImport'], {
      sessionStorage: { getItem: () => JSON.stringify(payload), removeItem() {} },
      uid: () => 'new1', sanitizeMapData: m => m, map: null, sel: null, history: [], hpos: -1,
      pushHistory() {}, $: () => ({}), render() {}, fit() {}, refreshList() {}, toast() {},
      Store: { save: async m => saved.push(m) },
    });
    assert.equal(await consumePendingImport(), true);
    for (const k of ['layoutParams', 'layoutConfig', 'styleConfig', 'lookConfig', 'themeConfig'])
      assert.deepEqual(saved[0][k], payload[k], k);
  });
});

describe('server mode refuses to overwrite a change made elsewhere', () => {
  function storeHarness(respond) {
    const calls = [];
    const fetch = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', headers: opt.headers || {} });
      const [status, body, etag] = respond(calls.at(-1));
      return { ok: status < 400, status, headers: { get: k => (k.toLowerCase() === 'etag' ? etag : null) },
               json: async () => body };
    };
    const Blob = class { constructor(p) { this.size = p.join('').length; } };
    const { fitsKeepalive } = loadFns(['fitsKeepalive'], { Blob });
    const ServerStore = loadConst('ServerStore', {
      fetch, appUrl: u => '/' + u, Blob, fitsKeepalive,
      serverTooLargeError: () => Object.assign(new Error('too large'), { tooLarge: true }),
    });
    return { ServerStore, calls };
  }

  test('a save names the revision it last read', async () => {
    const { ServerStore, calls } = storeHarness(c => (c.method === 'GET' ? [200, { id: 'm1' }, '"4"'] : [200, { ok: true, rev: 5 }]));
    await ServerStore.get('m1');
    await ServerStore.save({ id: 'm1' });
    assert.equal(calls[1].headers['If-Match'], '"4"');
    await ServerStore.save({ id: 'm1' });
    assert.equal(calls[2].headers['If-Match'], '"5"', 'and then the one its own save produced');
  });

  test('a new map\'s first save names none', async () => {
    const { ServerStore, calls } = storeHarness(() => [200, { ok: true, rev: 1 }]);
    await ServerStore.save({ id: 'fresh' });
    assert.equal(calls[0].headers['If-Match'], undefined);
  });

  test('409 is a conflict - not retried as a POST - and the next save goes through deliberately', async () => {
    let n = 0;
    const { ServerStore, calls } = storeHarness(c => {
      if (c.method === 'GET') return [200, { id: 'm1' }, '"1"'];
      return ++n === 1 ? [409, { error: 'conflict', rev: 3 }] : [200, { ok: true, rev: 4 }];
    });
    await ServerStore.get('m1');
    await assert.rejects(ServerStore.save({ id: 'm1' }), e => e.conflict === true && /changed elsewhere/.test(e.message));
    assert.deepEqual(calls.map(c => c.method), ['GET', 'PUT'], 'no POST fallback that would overwrite anyway');
    await ServerStore.save({ id: 'm1' });
    assert.equal(calls.at(-1).headers['If-Match'], '"3"');
  });

  test('this tab\'s own overlapping saves run one at a time, so they never conflict with each other', async () => {
    let inFlight = 0, most = 0, rev = 1;
    const { ServerStore } = storeHarness(() => [200, { ok: true, rev: ++rev }]);
    const slow = ServerStore._j.bind(ServerStore);
    ServerStore._j = async (...a) => { inFlight++; most = Math.max(most, inFlight); await tick(); const r = await slow(...a); inFlight--; return r; };
    await Promise.all([ServerStore.save({ id: 'm1' }), ServerStore.save({ id: 'm1' }), ServerStore.save({ id: 'm1' })]);
    assert.equal(most, 1);
  });
});
