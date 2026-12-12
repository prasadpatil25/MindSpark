// folderTree() is what the sidebar draws: which folders are visible, how they
// nest, and where each map hangs. Two of its rules exist because a write cannot
// enforce them: a map filed into a folder another device deleted, and a parent
// chain that loops or nests too deep. Both had to be tested here rather than at
// the write, because that is where the two devices meet.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns } from './helpers/load-app-fns.mjs';

const { folderTree } = loadFns(['folderTree', 'folderLookup'], {
  mapOrder: (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updated || 0) - (a.updated || 0),
  MAX_FOLDER_DEPTH: 10,
});

const folder = (id, parentId = null, over = {}) => ({ id, name: id, parentId, updated: 100, ...over });
const map = (id, folderId, over = {}) => ({ id, title: id, updated: 100, ...(folderId ? { folderId } : {}), ...over });
// The tree as pre-order lines: "a:m1", "a/b:m2" for folders and the maps filed
// in each, then "(m3)" for the maps in none. One assertion per whole shape.
function lines(tree) {
  const out = [];
  const walk = (node, prefix) => {
    const path = prefix ? prefix + '/' + node.id : node.id;
    out.push(path + (node.maps.length ? ':' + node.maps.map(m => m.id).join(',') : ''));
    for (const child of node.children) walk(child, path);
  };
  for (const f of tree.folders) walk(f, '');
  if (tree.maps.length) out.push('(' + tree.maps.map(m => m.id).join(',') + ')');
  return out;
}

describe('folderTree - the shape the sidebar draws', () => {
  test('nests folders and files each map where it says it belongs', () => {
    const tree = folderTree(
      [folder('a'), folder('b', 'a')],
      [map('m1', 'a'), map('m2', 'b'), map('m3')],
    );
    assert.deepEqual(lines(tree), ['a:m1', 'a/b:m2', '(m3)']);
  });

  test('a deleted folder is not drawn, and its maps move up to the nearest live folder', () => {
    const tree = folderTree(
      [folder('a'), folder('b', 'a'), folder('gone', 'b', { deletedAt: 5 })],
      [map('m1', 'gone'), map('m2')],
    );
    assert.deepEqual(lines(tree), ['a', 'a/b:m1', '(m2)']);
    const drawn = [];
    const walk = node => { drawn.push(node.id); node.children.forEach(walk); };
    tree.folders.forEach(walk);
    assert.equal(drawn.includes('gone'), false, 'the tombstone is not drawn as a folder');
  });

  test('a chain of deleted folders still resolves to the first live ancestor', () => {
    const tree = folderTree(
      [folder('a'), folder('x', 'a', { deletedAt: 1 }), folder('y', 'x', { deletedAt: 2 })],
      [map('m1', 'y')],
    );
    assert.deepEqual(lines(tree), ['a:m1']);
  });

  test('a map filed into a folder that no longer exists, live or tombstoned, shows at the top', () => {
    const tree = folderTree([folder('a')], [map('m1', 'never-existed'), map('m2', 'a')]);
    assert.deepEqual(lines(tree), ['a:m2', '(m1)']);
  });

  test('a folder whose whole chain is deleted shows at the top of its own', () => {
    const tree = folderTree(
      [folder('x', null, { deletedAt: 1 }), folder('y', 'x')],
      [map('m1', 'y')],
    );
    assert.deepEqual(lines(tree), ['y:m1']);
  });
});

describe('folderTree - chains a write cannot prevent', () => {
  test('two devices moving a folder into each other: both come out at the top', () => {
    const tree = folderTree([folder('a', 'b'), folder('b', 'a')], [map('m1', 'a')]);
    assert.deepEqual(lines(tree).sort(), ['a:m1', 'b']);
    assert.equal(tree.folders.length, 2, 'no folder disappears into the loop');
    assert.doesNotThrow(() => JSON.stringify(tree), 'the result must not be a cyclic object');
  });

  test('a three-way loop is broken the same way', () => {
    const tree = folderTree([folder('a', 'c'), folder('b', 'a'), folder('c', 'b')], []);
    assert.deepEqual(lines(tree).sort(), ['a', 'b', 'c']);
  });

  test('nesting past the depth limit is flattened at the top, and the rest keeps its shape', () => {
    const folders = [];
    for (let i = 1; i <= 12; i++) folders.push(folder('f' + i, i === 1 ? null : 'f' + (i - 1)));
    const tree = folderTree(folders, [map('m1', 'f12'), map('m2', 'f11')]);
    // f1..f10 nest; f11 would be 10 levels under f1 and f12 eleven, so both move up.
    let deepest = tree.folders.find(f => f.id === 'f1');
    let depth = 1;
    while (deepest.children.length) { deepest = deepest.children[0]; depth++; }
    assert.equal(depth, 10, 'ten levels are the limit that survives');
    assert.deepEqual(tree.folders.filter(f => ['f11', 'f12'].includes(f.id)).map(f => f.id).sort(), ['f11', 'f12']);
    assert.deepEqual(lines(tree).filter(l => l.startsWith('f11')).join(''), 'f11:m2');
  });
});

describe('folderTree - order', () => {
  test('folders are sorted by name, siblings the same, whatever order the file held', () => {
    const tree = folderTree(
      [folder('z', null, { name: 'Zebra' }), folder('a', null, { name: 'apple' }), folder('b', null, { name: 'Berry' }), folder('a1', 'a', { name: 'Aardvark' }), folder('a2', 'a', { name: 'Bison' })],
      [],
    );
    assert.deepEqual(tree.folders.map(f => f.id), ['a', 'b', 'z'], 'apple, Berry, Zebra');
    assert.deepEqual(tree.folders[0].children.map(f => f.id), ['a1', 'a2']);
  });

  test('maps keep the list order: pinned first, then most recently updated', () => {
    const tree = folderTree([folder('a')], [
      map('old', 'a', { updated: 10 }), map('new', 'a', { updated: 90 }), map('pin', 'a', { updated: 1, pinned: true }),
      map('loose', null, { updated: 20 }), map('loose-pin', null, { updated: 2, pinned: true }),
    ]);
    assert.deepEqual(tree.folders[0].maps.map(m => m.id), ['pin', 'new', 'old']);
    assert.deepEqual(tree.maps.map(m => m.id), ['loose-pin', 'loose']);
  });
});

describe('folderTree - input it must tolerate', () => {
  test('an empty repo draws nothing rather than throwing', () => {
    assert.deepEqual(folderTree([], []), { folders: [], maps: [] });
    assert.deepEqual(folderTree(undefined, undefined), { folders: [], maps: [] });
  });

  test('rows without an id are ignored, and a folder naming a missing parent is a root', () => {
    const tree = folderTree([{ name: 'no id' }, null, folder('a', 'missing-parent')], [{ title: 'no id' }, map('m1')]);
    assert.deepEqual(tree.folders.map(f => f.id), ['a']);
    assert.deepEqual(tree.maps.map(m => m.id), ['m1']);
  });

  test('a map that names no folder is unfiled even when the tree has folders', () => {
    assert.deepEqual(folderTree([folder('a')], [map('m1', null)]).maps.map(m => m.id), ['m1']);
  });
});
