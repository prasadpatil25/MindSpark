// The sidebar's creation entry: one ＋ that offers a map or a folder, and a new
// map created straight into a folder. The DOM wiring is a browser check; what is
// decided here is what the menu offers and what the new map carries.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadFns, extractFunction } from './helpers/load-app-fns.mjs';

describe('the creation menu offers what the store can make', () => {
  const items = supported => loadFns(['createMenuItems'], { foldersSupported: () => supported }).createMenuItems();

  test('a store with folders offers both, map first', () => {
    assert.deepEqual(items(true).map(i => i.action), ['map', 'folder']);
    assert.deepEqual(items(true).map(i => i.label), ['New mind map', 'New folder']);
  });

  test('a host store without folder methods is only offered a map', () => {
    assert.deepEqual(items(false).map(i => i.action), ['map']);
  });

  test('the + itself is never hidden, or a host store could not create anything', () => {
    const src = extractFunction('refreshList');
    assert.doesNotMatch(src, /newFolder\w*\.hidden\s*=/, 'the entry must not be hidden by store capabilities');
  });

  test('both items call the creation that already exists', () => {
    const src = extractFunction('openCreateMenu');
    assert.match(src, /createMap\(\)/, 'New mind map is the existing createMap()');
    assert.match(src, /createFolder\(null\)/, 'New folder is the existing createFolder()');
  });
});

describe('a map created inside a folder is filed from the start', () => {
  const blank = folderId => loadFns(['newBlankMap'], { uid: (() => { let n = 0; return () => 'id' + (++n); })(), PALETTE: ['#e0613a'] }).newBlankMap(folderId);

  test('the folder is on the map the blank map factory returns', () => {
    assert.equal(blank('f1').folderId, 'f1');
  });

  test('a map made without a folder carries none', () => {
    assert.equal('folderId' in blank(), false);
  });

  test('a click event passed in by a handler is not taken for a folder', () => {
    const event = { type: 'click', isTrusted: true, target: {} };
    assert.equal('folderId' in blank(event), false);
    assert.equal('folderId' in blank(''), false);
  });

  test('no handler hands its event to createMap() as the folder', () => {
    const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /(onclick\s*=|addEventListener\(\s*['"]\w+['"]\s*,)\s*createMap\b/,
      'wire createMap through ()=>createMap(), or the event becomes its folderId');
  });

  test('createMap() takes the folder and never invents a second path', () => {
    const src = extractFunction('createMap');
    assert.match(src, /newBlankMap\(folderId\)/);
    assert.equal(src.match(/newBlankMap\(/g).length, 1, 'one place builds a blank map');
  });

  test('creating into a folder unfolds it and remembers that', () => {
    const store = new Map();
    const localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    };
    localStorage.setItem('mindspark:folderFolds', JSON.stringify(['f1', 'f2']));
    const created = [];
    const { createMapInFolder } = loadFns(
      ['createMapInFolder', 'sideFolds', 'sideFoldsSave'],
      { SIDE_FOLDS_KEY: 'mindspark:folderFolds', localStorage, createMap: id => created.push(id), sideMsg: String },
    );
    createMapInFolder('f1');
    assert.deepEqual(created, ['f1'], 'the folder goes to createMap as its argument');
    assert.deepEqual(JSON.parse(localStorage.getItem('mindspark:folderFolds')), ['f2'], 'only that folder unfolds');
  });
});

describe('row menus can be used from the keyboard', () => {
  function armed() {
    const listeners = {};
    const focused = [];
    let removed = 0;
    const document = {
      addEventListener: () => {}, removeEventListener: () => {},
      querySelectorAll: () => [],
      activeElement: null,
    };
    const btn = name => ({ name, focus() { focused.push(name); document.activeElement = this; } });
    const first = btn('first'), second = btn('second');
    document.activeElement = first;
    const pop = {
      addEventListener: (t, fn) => { listeners[t] = fn; },
      querySelectorAll: () => [first, second],
      contains: () => false,
      remove() { removed++; },
    };
    const trigger = { contains: () => false, focus() { focused.push('trigger'); } };
    const window = { addEventListener: () => {}, removeEventListener: () => {} };
    const fns = loadFns(['armRowPop', 'closeRowMenu'], {
      _rowPop: null, _rowPopOut: null, document, window, isComposingKey: () => false,
    });
    fns.armRowPop(pop, trigger);
    return { listeners, focused, fns, get removed() { return removed; }, pop };
  }

  test('Escape closes the menu and hands focus back to its trigger', async () => {
    const a = armed();
    await new Promise(r => setTimeout(r, 0));
    const ev = { key: 'Escape', preventDefault() {}, stopPropagation() {} };
    a.listeners.keydown(ev);
    assert.equal(a.removed, 1, 'the pop is torn down');
    assert.deepEqual(a.focused, ['first', 'trigger'], 'focus goes back to the button that opened it');
  });

  test('the arrows move between the items and are consumed before the canvas sees them', async () => {
    const a = armed();
    await new Promise(r => setTimeout(r, 0));
    let stopped = 0;
    const ev = key => ({ key, preventDefault() {}, stopPropagation() { stopped++; } });
    a.listeners.keydown(ev('ArrowDown'));
    assert.deepEqual(a.focused.slice(-1), ['second']);
    a.listeners.keydown(ev('ArrowDown'));
    assert.deepEqual(a.focused.slice(-1), ['first'], 'it wraps');
    a.listeners.keydown(ev('ArrowUp'));
    assert.deepEqual(a.focused.slice(-1), ['second'], 'and wraps the other way');
    assert.equal(stopped, 3, 'every handled key is stopped, so the map does not act on it');
  });

  test('a composition in flight is left to the input method', async () => {
    const listeners = {};
    const pop = { addEventListener: (t, fn) => { listeners[t] = fn; }, querySelectorAll: () => [], contains: () => false, remove() {} };
    const document = { addEventListener: () => {}, removeEventListener: () => {}, querySelectorAll: () => [], activeElement: null };
    const fns = loadFns(['armRowPop', 'closeRowMenu'], {
      _rowPop: null, _rowPopOut: null, document, window: document, isComposingKey: () => true,
    });
    fns.armRowPop(pop, { contains: () => false });
    await new Promise(r => setTimeout(r, 0));
    let touched = 0;
    listeners.keydown({ key: 'Escape', preventDefault() { touched++; }, stopPropagation() { touched++; } });
    assert.equal(touched, 0, 'the handler returns before doing anything');
  });
});
