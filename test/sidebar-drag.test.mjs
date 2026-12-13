// Dragging a sidebar row: which drops change anything, and that a drop goes
// through the same move as the row menu. The gesture itself was checked in a
// browser (Chrome/CDP) against the local server mode.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst, extractFunction } from './helpers/load-app-fns.mjs';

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

  test('a drop goes through the same move as the row menu', () => {
    const src = extractFunction('sideDrop');
    assert.match(src, /moveMapTo\(drag\.id, li\.dataset\.folder\)/);
    assert.match(src, /moveFolderTo\(drag\.id, li\.dataset\.folder\)/);
    assert.match(src, /moveMapTo\(drag\.id, null\)/);
    assert.match(src, /moveFolderTo\(drag\.id, null\)/);
  });

  test('a hover unfold is not saved unless the drop stays in that folder', () => {
    const src = extractFunction('sideDragEnd');
    assert.match(src, /drag\.kept/);
    assert.doesNotMatch(extractFunction('sideDragOver'), /sideFoldsSave/,
      'hovering must not persist a fold');
  });
});
