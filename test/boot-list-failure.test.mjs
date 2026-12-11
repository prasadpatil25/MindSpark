// In server mode a brief failure of GET /api/maps at startup used to read as
// "no maps": boot then created a blank map on the server, once per such boot,
// and the user saw an empty sidebar (#86). The list now throws, and boot waits
// for the server instead of creating anything.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { extractFunction, extractConst, loadConst } from './helpers/load-app-fns.mjs';

const tick = () => new Promise(r => setImmediate(r));

// Boot lists twice after a recovery: once to see the server is back, once in
// _proceedBoot itself, so a list result is queued for each.
function boot(listResults) {
  const timers = [], toasts = [], created = [], listeners = {};
  let refreshed = 0;
  const context = vm.createContext({
    window: {
      addEventListener: (k, f) => { (listeners[k] ||= new Set()).add(f); },
      removeEventListener: (k, f) => { listeners[k]?.delete(f); },
    },
    URLSearchParams, location: { search: '' }, console: { warn() {} },
    localStorage: { getItem: () => '1', setItem() {} },
    loadUserTemplates() {}, consumePendingImport: async () => false,
    loadMap: async id => { context.map = { id }; return true; },
    createMap: () => { created.push(1); context.map = { id: 'new' }; },
    refreshList: () => { refreshed++; },
    toast: m => toasts.push(m),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    SAVE_RETRY_MS: extractConst('SAVE_RETRY_MS'),
    map: null,
    Store: { list: async () => { const r = listResults.shift(); if (r instanceof Error) throw r; return r; } },
  });
  vm.runInContext(['_proceedBoot', '_bootListFailed', '_bootRetryNow'].map(extractFunction).join('\n')
    + '\nlet _bootRetryTimer=0, _bootRetries=0;\nasync function proceedBoot(){ await _proceedBoot(); }', context);
  return { context, timers, toasts, created, listeners, get refreshed() { return refreshed; } };
}

describe('boot when the server cannot list maps', () => {
  test('nothing is created; the failure is said once and retried with a back-off', async () => {
    const b = boot([new Error('503'), new Error('503'), [{ id: 'm1' }], [{ id: 'm1' }]]);
    await b.context._proceedBoot();
    assert.equal(b.created.length, 0, 'no stray blank map');
    assert.equal(b.context.map, null);
    assert.equal(b.toasts.length, 1); assert.match(b.toasts[0], /Couldn.t load your maps.*Retrying/);
    assert.deepEqual(b.timers.map(t => t.ms), [4000]);
    await b.timers[0].fn(); await tick();
    assert.deepEqual(b.timers.map(t => t.ms), [4000, 8000]);
    assert.equal(b.toasts.length, 1, 'not repeated on every retry');
    await b.timers[1].fn(); await tick();
    assert.equal(b.context.map.id, 'm1', 'once it answers, the latest map opens');
    assert.equal(b.listeners.online.size, 0, 'and the online listener is gone');
  });

  test('going back online retries at once', async () => {
    const b = boot([new Error('Failed to fetch'), [{ id: 'm1' }], [{ id: 'm1' }]]);
    await b.context._proceedBoot();
    await [...b.listeners.online][0](); await tick();
    assert.equal(b.context.map.id, 'm1');
  });

  test('a map started while waiting is kept: only the sidebar is refreshed', async () => {
    const b = boot([new Error('503'), [{ id: 'm1' }]]);
    await b.context._proceedBoot();
    b.context.map = { id: 'mine' };
    await b.timers[0].fn(); await tick();
    assert.equal(b.context.map.id, 'mine');
    assert.equal(b.refreshed, 1);
  });

  test('an empty list that the server did answer still starts a first map', async () => {
    const b = boot([[]]);
    await b.context._proceedBoot();
    assert.equal(b.created.length, 1);
    assert.equal(b.toasts.length, 0);
  });

  test('ServerStore.list throws when the server does not answer', async () => {
    const ServerStore = loadConst('ServerStore', {
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }), appUrl: u => '/' + u,
      Blob: class {}, fitsKeepalive: () => false, serverTooLargeError: () => new Error('x'),
    });
    await assert.rejects(ServerStore.list(), /503/);
  });
});
