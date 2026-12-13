// Four ways an edit or a delete went wrong, each run against the shipped code:
//  - deleting a map left its tab open, and an edit made in that tab saved the
//    map back (the server creates a missing map on PUT);
//  - an autosave that came due while the delete was on the wire did the same,
//    because pending saves were only dropped after the delete returned;
//  - a shared map's failed save was never retried and did not hold the page,
//    and the save sent on the way out was cancelled with the page;
//  - a failed delete in server mode was swallowed and announced as done.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, extractConst, loadFns, loadConst } from './helpers/load-app-fns.mjs';

const tick = () => new Promise(r => setImmediate(r));
const SAVE_RETRY_MS = JSON.stringify(extractConst('SAVE_RETRY_MS'));

// Fake timers that honour clearTimeout, so a cancelled save really never fires.
function fakeTimers() {
  let next = 1; const live = new Map();
  return {
    live,
    setTimeout: (fn, ms) => { const id = next++; live.set(id, { fn, ms }); return id; },
    clearTimeout: id => { live.delete(id); },
    // Fire everything queued now, without waiting for what it starts.
    fire() { const out = []; for (const [id, t] of [...live]) { live.delete(id); out.push(t.fn()); } return out; },
    delays() { return [...live.values()].map(t => t.ms); },
  };
}
const el = () => ({ classList: { add() {}, remove() {} }, textContent: '' });

describe('deleting a map', () => {
  const FNS = ['_runSave', 'scheduleSave', 'hasUnsavedWork', 'holdPendingSaves', 'dropPendingSaves',
    'deleteMapEverywhere', 'closeTabsFor', '_mapCopies', 'togglePin', 'setMapField', 'moveMapTo', 'sideMsg',
    'deleteFolderEverywhere', 'pendingSaveTargets', 'takeStoredFolder'];

  function harness({ save = async () => {}, remove = async () => {}, get = async id => ({ id }), list = async () => [], removeFolder = async () => 0 } = {}) {
    const t = fakeTimers();
    const saves = [], removes = [], toasts = [];
    const Store = { save: m => { saves.push(m.id); return save(m); }, remove: id => { removes.push(id); return remove(id); }, get, list, removeFolder };
    const pill = el(), text = el();
    const $ = s => (s === '#savePill' ? pill : text);
    const api = new Function('$', 'setTimeout', 'clearTimeout', 'toast', 'Store', 'MODE', 'forgeName', 'READONLY', 'render', 'renderTabs', 'refreshList', `
      let map = null, saveTimer = null, _pendingSaveMap = null, _cloudSaveTimer = 0, _tabs = [], _tabActive = -1;
      let scheduleCloudSave = () => {}, _sideTreeHtml = null;
      const _saveRuns = new WeakMap(); let _savesInFlight = 0; const _saveFailed = new Set();
      const SAVE_RETRY_MS = ${SAVE_RETRY_MS};
      const _deletedHere = new Map(), _parkedSaves = new Set(), _saveFlights = new Map();
      // Stands in for the real tab switch, which needs the whole canvas; what is
      // under test is which tab closeTabsFor() picks.
      function _activateTab(i){ _tabActive = i; map = _tabs[i].map; }
      ${FNS.map(extractFunction).join('\n')}
      return { ${FNS.join(', ')},
        get map(){ return map; }, set map(v){ map = v; },
        openTabs(list, active){ _tabs = list.map(m => ({ key: m.id, title: '', map: m })); _tabActive = active; map = _tabs[active].map; },
        get tabs(){ return _tabs.map(x => x.key); }, get active(){ return _tabActive; } };`)(
      $, t.setTimeout, t.clearTimeout, m => toasts.push(m), Store, 'server', () => 'GitHub', false, () => {}, () => {}, () => {});
    return { api, t, saves, removes, toasts };
  }

  test('an autosave that comes due during the delete is not sent', async () => {
    let finish;
    const h = harness({ remove: () => new Promise(r => { finish = r; }) });
    h.api.map = { id: 'm1' };
    h.api.scheduleSave();                       // an edit just before the delete
    const del = h.api.deleteMapEverywhere('m1');
    h.api.scheduleSave();                       // and one while it is on the wire
    await Promise.all(h.t.fire());
    finish(); await del;
    assert.deepEqual(h.saves, [], 'nothing writes the map back');
    assert.deepEqual(h.removes, ['m1']);
    assert.equal(h.api.map, null);
    assert.equal(h.api.hasUnsavedWork(), false, 'and nothing is left to hold the page');
  });

  test('a save already on the wire lands before the delete goes out, and the edit queued behind it is dropped', async () => {
    let release;
    const h = harness({ save: () => new Promise(r => { release = r; }) });
    h.api.map = { id: 'm1' };
    h.api.scheduleSave(); h.t.fire();           // the save goes out
    h.api.scheduleSave(); h.t.fire();           // an edit while it flies queues behind it
    const del = h.api.deleteMapEverywhere('m1');
    await tick();
    assert.deepEqual(h.removes, [], 'the delete waits for the save on the wire');
    release(); await del;
    assert.deepEqual(h.removes, ['m1']);
    assert.deepEqual(h.saves, ['m1'], 'the queued save is not sent after the delete');
  });

  test('a delete that fails sends the held edit after all', async () => {
    const h = harness({ remove: async () => { throw new Error('the server could not be reached'); } });
    h.api.map = { id: 'm1' };
    h.api.scheduleSave();
    await assert.rejects(h.api.deleteMapEverywhere('m1'), /could not be reached/);
    await tick();
    assert.deepEqual(h.saves, ['m1']);
    assert.equal(h.api.map.id, 'm1', 'the map stays open');
    h.api.scheduleSave();
    assert.equal(h.t.live.size, 1, 'and later edits save as usual');
  });

  test('a stale copy of a deleted map is never saved, and does not hold the page', async () => {
    const h = harness();
    h.api.map = { id: 'm1' };
    await h.api.deleteMapEverywhere('m1');
    await h.api._runSave({ id: 'm1' });
    assert.deepEqual(h.saves, []);
    assert.equal(h.api.hasUnsavedWork(), false);
  });

  test('its tab closes, and the tab next to it takes over', async () => {
    const h = harness();
    const [a, b, c] = ['a', 'b', 'c'].map(id => ({ id }));
    h.api.openTabs([a, b, c], 1);
    await h.api.deleteMapEverywhere('b');
    assert.deepEqual(h.api.tabs, ['a', 'c']);
    assert.equal(h.api.map, a);
    await h.api.deleteMapEverywhere('c');       // a background tab
    assert.deepEqual(h.api.tabs, ['a']);
    assert.equal(h.api.active, 0); assert.equal(h.api.map, a);
    await h.api.deleteMapEverywhere('a');       // the last one
    assert.deepEqual(h.api.tabs, []);
    assert.equal(h.api.map, null);
  });

  test('deleting a tab before the active one keeps the active one', async () => {
    const h = harness();
    const [a, b, c] = ['a', 'b', 'c'].map(id => ({ id }));
    h.api.openTabs([a, b, c], 2);
    await h.api.deleteMapEverywhere('a');
    assert.deepEqual(h.api.tabs, ['b', 'c']);
    assert.equal(h.api.active, 1); assert.equal(h.api.map, c);
  });

  test('pinning a map open in another tab pins that tab\'s copy too', async () => {
    const fresh = { id: 'b' };
    const h = harness({ get: async () => fresh });
    const a = { id: 'a' }, tabCopy = { id: 'b' };
    h.api.openTabs([a, tabCopy], 0);
    await h.api.togglePin('b');
    assert.equal(fresh.pinned, true);
    assert.equal(tabCopy.pinned, true, 'or that tab\'s next save would undo the pin');
  });

  test('moving a map open in another tab files that tab\'s copy too', async () => {
    const h = harness();
    const a = { id: 'a' }, tabCopy = { id: 'b', folderId: 'old' };
    h.api.openTabs([a, tabCopy], 0);
    await h.api.moveMapTo('b', 'new');
    assert.equal(tabCopy.folderId, 'new', 'or that tab\'s next save would file it back');
    await h.api.moveMapTo('b', null);
    assert.equal('folderId' in tabCopy, false, 'and to the top level is no folder at all');
  });

  test('a move or a pin that fails leaves every copy as it was', async () => {
    const h = harness({ save: async () => { throw new Error('offline'); } });
    const open = { id: 'a', folderId: 'old' };
    h.api.openTabs([open], 0);
    await h.api.moveMapTo('a', 'new');
    assert.equal(open.folderId, 'old', 'or the next autosave would make the move the user was told failed');
    await h.api.togglePin('a');
    assert.equal('pinned' in open, false);
    assert.equal(h.toasts.filter(t => /Could not/.test(t)).length, 2, 'and each failure is said');
  });

  test('a folder delete re-files every copy of a map open here, not only the open one', async () => {
    // Server mode: the delete filed the folder's maps one level up, under 'parent'.
    const h = harness({ get: async id => ({ id, folderId: 'parent' }), list: async () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    const open = { id: 'a', folderId: 'gone' }, inTab = { id: 'b', folderId: 'gone' }, elsewhere = { id: 'c', folderId: 'other' };
    h.api.openTabs([open, inTab, elsewhere], 0);
    await h.api.deleteFolderEverywhere('gone');
    assert.equal(open.folderId, 'parent', 'the open map');
    assert.equal(inTab.folderId, 'parent', 'and the copy in a background tab, whose next save would file it back');
    assert.equal(elsewhere.folderId, 'other', 'a map in another folder is left alone');
  });

  test('an autosave waiting when the map is moved goes out after it, carrying the move', async () => {
    let finish;
    const order = [];
    const h = harness({ save: m => { order.push(m.folderId || 'top'); return order.length === 1 ? new Promise(r => { finish = r; }) : Promise.resolve(); } });
    const open = { id: 'a' };
    h.api.openTabs([open], 0);
    h.api.scheduleSave();                  // an edit's debounced save, not yet sent
    const moving = h.api.moveMapTo('a', 'f1');
    await tick();
    assert.deepEqual(order, ['f1'], 'the waiting save is held, not sent ahead of the move');
    finish(); await moving; await tick();
    assert.deepEqual(order, ['f1', 'f1'], 'then it goes out, and it carries the folder');
    assert.equal(h.t.live.size, 0, 'and nothing is left waiting');
  });
});

describe('server mode reports a failed delete', () => {
  function serverStore(respond) {
    const calls = [];
    const fetch = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', headers: opt.headers || {} });
      const [status, body, etag] = await respond(calls.at(-1));
      return { ok: status < 400, status, headers: { get: k => (k.toLowerCase() === 'etag' ? etag : null) }, json: async () => body };
    };
    const Blob = class { constructor(p) { this.size = p.join('').length; } };
    const { fitsKeepalive } = loadFns(['fitsKeepalive'], { Blob });
    const ServerStore = loadConst('ServerStore', {
      fetch, appUrl: u => '/' + u, Blob, fitsKeepalive,
      serverTooLargeError: () => Object.assign(new Error('too large'), { tooLarge: true }),
    });
    return { ServerStore, calls };
  }

  test('a refused delete is thrown in words, and the map keeps its revision', async () => {
    const { ServerStore, calls } = serverStore(c => (c.method === 'GET' ? [200, { id: 'm1' }, '"4"'] : c.method === 'DELETE' ? [500, { error: 'x' }] : [200, { ok: true, rev: 5 }]));
    await ServerStore.get('m1');
    await assert.rejects(ServerStore.remove('m1'), /the server answered HTTP 500/);
    await ServerStore.save({ id: 'm1' });
    assert.equal(calls.at(-1).headers['If-Match'], '"4"', 'a save after a failed delete is still checked against the server');
  });

  test('an unreachable server is said so', async () => {
    const { ServerStore } = serverStore(() => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(ServerStore.remove('m1'), /could not be reached/);
  });

  test('a delete that went through forgets the revision', async () => {
    const { ServerStore, calls } = serverStore(c => (c.method === 'GET' ? [200, { id: 'm1' }, '"4"'] : c.method === 'DELETE' ? [204, null] : [200, { ok: true, rev: 1 }]));
    await ServerStore.get('m1');
    await ServerStore.remove('m1');
    await ServerStore.save({ id: 'm1' });
    assert.equal(calls.at(-1).headers['If-Match'], undefined);
  });
});

describe('a shared map\'s edits are not lost', () => {
  const FNS = ['_cloudSaveSettled', '_cloudSaveFailed', '_doCloudSave', 'scheduleCloudSave', 'flushCloudSave',
    'hasUnsavedWork', '_collabHeaders', '_collabFetchNow', 'fitsKeepalive'];

  function harness({ patch, flush }) {
    const t = fakeTimers();
    const toasts = [], sent = [];
    const text = el();
    const $ = s => (s === '#saveText' ? text : el());
    const ok = () => ({ ok: true, status: 200, json: async () => null, headers: { get: () => null } });
    const deps = {
      $, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, toast: m => toasts.push(m),
      sharedApiUrl: id => 'https://collab.example/api/collab/' + id,
      _shareePayload: m => ({ nodes: m.nodes }),
      cloudDiff: (a, b) => (JSON.stringify(a) === JSON.stringify(b) ? [] : [{ t: 'node' }]),
      _collabFetch: async () => { const r = await patch(); return r || ok(); },
      fetch: (url, opts) => { sent.push({ url, opts }); return (flush ? flush() : Promise.resolve()).then(r => r || ok()); },
      Session: { cached: () => 'jwt1' },
      adoptCloudMerged() {}, _cloneObj: o => JSON.parse(JSON.stringify(o)), _noteCloudRev() {}, nudgeCloudPoll() {},
      _recoverCloudSave: async () => false,
      Blob: class { constructor(p) { this.size = p.join('').length; } },
    };
    const names = Object.keys(deps);
    const api = new Function(...names, `
      let map = null, saveTimer = null, _savesInFlight = 0, _cloudSaveTimer = 0, _cloudPollSig = '', _cloudPollRev = null;
      const _saveFailed = new Set(), _parkedSaves = new Set();
      const SAVE_RETRY_MS = ${SAVE_RETRY_MS};
      let _cloudUnsaved = null, _cloudFails = 0, _cloudRetryTimer = 0;   // as declared in app.js
      ${FNS.map(extractFunction).join('\n')}
      return { ${FNS.join(', ')}, get map(){ return map; }, set map(v){ map = v; } };`)(...names.map(k => deps[k]));
    api.map = { id: 'shared-r', _cloudEdit: { id: 'r', token: 'tok' }, _cloudBase: { nodes: {} }, nodes: { a: 1 } };
    return { api, t, toasts, sent, text };
  }

  test('a failed save holds the page, is retried with a back-off, and lets go once it lands', async () => {
    let up = false;
    const h = harness({ patch: async () => { if (!up) throw new TypeError('Failed to fetch'); } });
    await h.api._doCloudSave(h.api.map._cloudEdit);
    assert.equal(h.api.hasUnsavedWork(), true, 'closing the tab now asks first');
    assert.deepEqual(h.t.delays(), [4000]);
    assert.equal(h.toasts.length, 1); assert.match(h.toasts[0], /retrying/);
    await Promise.all(h.t.fire());
    assert.deepEqual(h.t.delays(), [8000], 'backing off');
    assert.equal(h.toasts.length, 1, 'said once, not on every retry');
    up = true;
    await Promise.all(h.t.fire());
    assert.equal(h.api.hasUnsavedWork(), false);
    assert.equal(h.text.textContent, 'Saved');
  });

  test('the save on the way out leaves at once, keepalive, with the identity already held', () => {
    const h = harness({ patch: async () => {} });
    h.api.scheduleCloudSave();
    h.api.flushCloudSave();
    assert.equal(h.sent.length, 1, 'sent in this task: nothing is awaited first');
    const { opts } = h.sent[0];
    assert.equal(opts.method, 'PATCH');
    assert.equal(opts.keepalive, true);
    assert.equal(opts.headers.Authorization, 'Bearer jwt1');
    assert.equal(opts.headers['X-Edit-Token'], 'tok');
    assert.equal(h.t.live.size, 0, 'the debounced save is not sent a second time');
  });

  test('a failed save is sent on the way out too', () => {
    const h = harness({ patch: async () => {} });
    h.api._cloudSaveFailed(h.api.map, true);
    h.api.flushCloudSave();
    assert.equal(h.sent.length, 1);
  });

  test('if that fails and the map is still open, the edit is held and retried', async () => {
    const h = harness({ patch: async () => {}, flush: () => Promise.reject(new TypeError('Failed to fetch')) });
    h.api.scheduleCloudSave();
    h.api.flushCloudSave();
    await tick();
    assert.equal(h.api.hasUnsavedWork(), true);
    assert.equal(h.t.live.size, 1, 'a retry is queued');
  });

  test('if it fails after leaving the map, that is said', async () => {
    const h = harness({ patch: async () => {}, flush: () => Promise.resolve({ ok: false, status: 503 }) });
    h.api.scheduleCloudSave();
    h.api.flushCloudSave(true);
    h.api.map = { id: 'next' };
    await tick();
    assert.equal(h.toasts.length, 1); assert.match(h.toasts[0], /was not saved \(HTTP 503\)/);
    assert.equal(h.api.hasUnsavedWork(), false, 'the map is gone from this tab, so nothing is held for it');
  });
});

describe('keepalive', () => {
  const { fitsKeepalive } = loadFns(['fitsKeepalive'], { Blob: globalThis.Blob });
  test('a small body may be keepalive, a large one never, and a large one is not measured', () => {
    assert.equal(fitsKeepalive('x'.repeat(1000)), true);
    assert.equal(fitsKeepalive('é'.repeat(25000)), true, '50,000 bytes');
    assert.equal(fitsKeepalive('é'.repeat(35000)), false, '70,000 bytes');
    let built = 0;
    const { fitsKeepalive: counted } = loadFns(['fitsKeepalive'], { Blob: class { constructor() { built++; this.size = 0; } } });
    assert.equal(counted('x'.repeat(5_000_000)), false);
    assert.equal(built, 0, 'a multi-megabyte map is not copied into a Blob on every save');
    assert.equal(fitsKeepalive(undefined), false);
  });
});
