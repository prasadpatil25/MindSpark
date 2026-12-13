// Dragging a sidebar row: which drops change anything, and that a drop goes
// through the same move as the row menu. The gesture itself was checked in a
// browser (Chrome/CDP) against the local server mode.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst, extractFunction } from './helpers/load-app-fns.mjs';
import { El } from './helpers/fake-tree-dom.mjs';

describe('a drop that would change nothing is refused', () => {
  const folders = [
    { id: 'a', name: 'A', parentId: null, updated: 1 },
    { id: 'b', name: 'B', parentId: 'a', updated: 1 },
    { id: 'c', name: 'C', parentId: null, updated: 1 },
  ];
  const entries = new Map([
    ['m1', { id: 'm1', folderId: 'a' }],
    ['m2', { id: 'm2' }],
  ]);
  const api = loadFns(
    ['sideCanDropInto', 'sideCanDropTop', 'sideRowContainer', 'folderMoveError', 'folderLookup'],
    { _foldersCache: folders, _sideEntries: entries, MAX_FOLDER_DEPTH: 10 },
  );

  test('a map already in that folder, and a top-level map onto the top level', () => {
    assert.equal(api.sideCanDropInto({ kind: 'map', id: 'm1' }, 'a'), false);
    assert.equal(api.sideCanDropInto({ kind: 'map', id: 'm1' }, 'c'), true);
    assert.equal(api.sideCanDropTop({ kind: 'map', id: 'm1' }), true);
    assert.equal(api.sideCanDropTop({ kind: 'map', id: 'm2' }), false);
  });

  test('a folder onto itself, its current parent, or its own subtree', () => {
    assert.equal(api.sideCanDropInto({ kind: 'folder', id: 'a' }, 'a'), false, 'onto itself');
    assert.equal(api.sideCanDropInto({ kind: 'folder', id: 'b' }, 'a'), false, 'onto its current parent');
    assert.equal(api.sideCanDropInto({ kind: 'folder', id: 'a' }, 'b'), false, 'onto its own child');
    assert.equal(api.sideCanDropInto({ kind: 'folder', id: 'b' }, 'c'), true, 'onto an unrelated folder');
  });

  test('the top level takes a folder that is filed, not one already there', () => {
    assert.equal(api.sideCanDropTop({ kind: 'folder', id: 'b' }), true);
    assert.equal(api.sideCanDropTop({ kind: 'folder', id: 'a' }), false);
  });
});

describe('the drag carries its own type', () => {
  test('no text/plain, so nothing is dropped elsewhere as text', () => {
    assert.equal(loadConst('SIDE_DRAG_TYPE'), 'application/x-mindspark-row');
    const src = extractFunction('sideDragStart');
    assert.match(src, /setData\(SIDE_DRAG_TYPE/, 'the only type set is ours');
    assert.doesNotMatch(src, /text\/plain/);
  });

});

// The handlers themselves, run over a fake tree:
//   #sideTree > ul.ol-tree > P (folded) > X (folded)
//                          > A > ma
//                          > m
describe('dragging over the tree', () => {
  const TYPE = loadConst('SIDE_DRAG_TYPE');
  const FNS = ['sideDragRow', 'sideRowKind', 'sideRowContainer', 'sideCanDropInto', 'sideCanDropTop',
    'sideClearHighlight', 'sideDropTarget', 'sideHoverExpand', 'sideFolderPath',
    'sideDragStart', 'sideDragOver', 'sideDragLeave', 'sideDrop', 'sideDragEnd',
    'folderMoveError', 'folderLookup', 'sideFolds', 'sideFoldsSave', 'olSetFolded'];

  function world() {
    const tree = new El('div', ''); tree.id = 'sideTree';
    const top = tree.append(new El('ul', 'ol-tree'));
    const node = (cls, data) => { const li = new El('li', 'ol-node ' + cls); li.dataset = data; li.isConnected = true; return li; };
    const folderRow = (id, folded) => {
      const li = node('side-folder' + (folded ? ' collapsed' : ''), { folder: id });
      li.setAttribute('aria-expanded', folded ? 'false' : 'true');
      return { li, row: li.append(new El('div', 'ol-row')), sub: li.append(new El('ul', 'ol-sub')) };
    };
    const mapRow = id => { const li = node('side-map', { map: id }); return { li, row: li.append(new El('div', 'ol-row')) }; };
    const P = folderRow('P', true), X = folderRow('X', true), A = folderRow('A', false), ma = mapRow('ma'), m = mapRow('m');
    top.append(P.li); P.sub.append(X.li); top.append(A.li); A.sub.append(ma.li); top.append(m.li);

    const all = () => { const out = []; const walk = n => { out.push(n); n.children.forEach(walk); }; walk(tree); return out; };
    const document = {
      querySelectorAll: sel => all().filter(n => (sel.includes('drop-') ? n.cls.has('drop-target') || n.cls.has('drop-top')
        : sel.includes('dragging') ? n.cls.has('dragging') : n.cls.has('ol-node'))),
    };
    const store = new Map([['mindspark:folderFolds', JSON.stringify(['P', 'X'])]]);
    const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
    const timers = [];
    const moves = [];
    const fns = loadFns(FNS, {
      _foldersCache: [
        { id: 'P', name: 'P', parentId: null, updated: 1 },
        { id: 'X', name: 'X', parentId: 'P', updated: 1 },
        { id: 'A', name: 'A', parentId: null, updated: 1 },
      ],
      _sideEntries: new Map([['ma', { id: 'ma', folderId: 'A' }], ['m', { id: 'm' }]]),
      MAX_FOLDER_DEPTH: 10, SIDE_DRAG_TYPE: TYPE, SIDE_FOLDS_KEY: 'mindspark:folderFolds', localStorage, document,
      setTimeout: fn => timers.push(fn), clearTimeout: id => { if (id) timers[id - 1] = null; },
      moveMapTo: (id, to) => moves.push(['map', id, to]), moveFolderTo: (id, to) => moves.push(['folder', id, to]),
      _sideDrag: null, _sideDragAt: 0, _sideDragHot: null, _sideExpandTimer: 0, _sideExpandRow: null,
    });
    const dataTransfer = { types: [TYPE], setData() {}, effectAllowed: '', dropEffect: '' };
    const ev = target => ({ target, dataTransfer, relatedTarget: null, currentTarget: tree, preventDefault() { this.prevented = true; } });
    return {
      tree, P, X, A, ma, m, moves,
      folds: () => JSON.parse(store.get('mindspark:folderFolds')),
      outlined: () => all().filter(n => n.cls.has('drop-target') || n.cls.has('drop-top')),
      fire: () => { const due = timers.splice(0); due.forEach(fn => fn && fn()); },
      start: row => fns.sideDragStart(ev(row)),
      over: row => fns.sideDragOver(ev(row)),
      drop: row => { const e = ev(row); fns.sideDrop(e); return !!e.prevented; },
      end: () => fns.sideDragEnd(),
    };
  }

  test('the outline goes when the pointer moves onto a row that refuses the drop', () => {
    const w = world();
    w.start(w.m.row);
    w.over(w.A.row);
    assert.deepEqual(w.outlined(), [w.A.li]);
    w.over(w.ma.row);
    assert.deepEqual(w.outlined(), [], 'a map row takes no drop, so nothing may look as if it does');
    w.over(w.A.row);
    w.over(w.m.row);
    assert.deepEqual(w.outlined(), []);
  });

  test('a folded folder the pointer has already left does not open', () => {
    const w = world();
    w.start(w.m.row);
    w.over(w.P.row);
    w.over(w.ma.row);
    w.fire();
    assert.equal(w.P.li.classList.contains('collapsed'), true);
  });

  test('a drop into a nested folder keeps it and the folders above it open, and remembers that', () => {
    const w = world();
    w.start(w.m.row);
    w.over(w.P.row); w.fire();
    assert.equal(w.P.li.classList.contains('collapsed'), false, 'hovering opens P');
    w.over(w.X.row); w.fire();
    assert.equal(w.drop(w.X.row), true);
    w.end();
    assert.deepEqual(w.moves, [['map', 'm', 'X']]);
    assert.equal(w.P.li.classList.contains('collapsed'), false, 'or the map just moved is hidden in a folded P');
    assert.equal(w.X.li.classList.contains('collapsed'), false);
    assert.deepEqual(w.folds(), [], 'and the next redraw keeps them open');
  });

  test('a drag that lands nowhere folds back what hovering opened, and saves nothing', () => {
    const w = world();
    w.start(w.m.row);
    w.over(w.P.row); w.fire();
    w.end();
    assert.equal(w.P.li.classList.contains('collapsed'), true);
    assert.deepEqual(w.folds(), ['P', 'X']);
    assert.deepEqual(w.moves, []);
  });

  test('a drop does what the outline said, through the same move as the row menu', () => {
    let w = world();
    w.start(w.m.row);
    assert.equal(w.drop(w.ma.row), false, 'not onto a map row');
    assert.equal(w.drop(w.tree), false, 'not to the top level, where it already is');
    assert.deepEqual(w.moves, []);

    w = world();
    w.start(w.ma.row);
    assert.equal(w.drop(w.A.row), false, 'not into the folder it is in');
    assert.equal(w.drop(w.tree), true);
    assert.deepEqual(w.moves, [['map', 'ma', null]]);

    w = world();
    w.start(w.X.row);
    assert.equal(w.drop(w.A.row), true);
    assert.deepEqual(w.moves, [['folder', 'X', 'A']]);
  });
});
