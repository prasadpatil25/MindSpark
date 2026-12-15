// A #shared= link opens without an account when its room allows that. The
// visitor has nowhere to keep maps, though: anything that would save one asks
// for a sign-in first, because a map that can never be saved is lost work. And
// a visitor who has more access than the link gives needs a way to sign in.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFns, extractFunction } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

function setup({ MODE = 'cloud', user = null, map = null } = {}) {
  const shown = [], flushed = [];
  const src = ['signedOut', 'askSignIn', 'needSignIn'].map(extractFunction).join('\n');
  const api = new Function('MODE', 'CloudStore', 'map', 'flushCloudSave', 'showLoginOverlay',
    `let _pendingSharedLink=null;\n${src}\nreturn { signedOut, askSignIn, needSignIn, pending:()=>_pendingSharedLink };`)(
    MODE, { user }, map, a => flushed.push(a), o => shown.push(o));
  return { ...api, shown, flushed };
}

describe('needSignIn()', () => {
  test('a signed-in user and a server-mode user are never stopped', () => {
    for (const o of [{ user: { login: 'ada' } }, { MODE: 'server' }]) {
      const s = setup({ ...o, map: { _cloudView: 'r1' } });
      assert.equal(s.needSignIn(), false);
      assert.deepEqual(s.shown, []);
    }
  });
  test('a signed-out visitor is sent to sign-in, their edit is sent, and the map comes back afterwards', () => {
    const s = setup({ map: { _cloudView: 'r1', _cloudEdit: { id: 'r1', token: 'e1' } } });
    assert.equal(s.needSignIn(), true);
    assert.deepEqual(s.flushed, [true]);
    assert.deepEqual(s.pending(), { id: 'r1', token: 'e1' });
    assert.deepEqual(s.shown, [{ back: true }]);
  });
  test('from a view link there is no edit token to keep', () => {
    const s = setup({ map: { _cloudView: 'r1' } });
    s.askSignIn();
    assert.deepEqual(s.pending(), { id: 'r1', token: null });
  });
  test('with no map open there is nothing to go back to', () => {
    const s = setup();
    s.needSignIn();
    assert.deepEqual(s.shown, [{ back: false }]);
    assert.equal(s.pending(), null);
  });
});

describe('everything that would save a new map asks first', () => {
  for (const name of ['createMap', 'createMapFromTemplate', 'duplicateMap', 'importFile', 'createFolder']) {
    test(`${name}() stops before it touches anything`, () => {
      const src = extractFunction(name);
      const guard = src.indexOf('needSignIn()');
      assert.notEqual(guard, -1, `${name}() must call needSignIn()`);
      for (const later of ['exitSharedMode(', 'Store.', 'createElement(', 'prompt(']) {
        const at = src.indexOf(later);
        assert.ok(at === -1 || guard < at, `the guard must come before ${later}`);
      }
    });
  }
});

describe('opening the link', () => {
  const enter = (data) => {
    const applied = [];
    const { tryEnterSharedMap } = loadFns(['tryEnterSharedMap'], {
      location: { hash: '#shared=r1:e1' },
      _fetchSharedMap: async () => data,
      _applySharedMap: (...a) => applied.push(a),
    });
    return { run: tryEnterSharedMap, applied };
  };
  test('a room that lets the visitor in is opened with the link\'s access', async () => {
    const data = { title: 'T', rootId: 'a', nodes: {} };
    const e = enter(data);
    assert.equal(await e.run(), true);
    assert.deepEqual(e.applied, [['r1', 'e1', data]]);
  });
  test('a room that does not is left for sign-in', async () => {
    const e = enter(null);
    assert.equal(await e.run(), false);
    assert.deepEqual(e.applied, []);
  });
  test('boot tries the room first and falls back to sign-in', () => {
    const open = APP.indexOf('_sh && await tryEnterSharedMap()');
    const login = APP.indexOf('showLoginOverlay({ shared:true })');
    assert.ok(open !== -1 && login !== -1 && open < login);
  });
});
