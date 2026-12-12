// Deleting a folder is the operation the reviewer asked to be safe by default:
// the maps move up to the parent unless the user explicitly says to delete them
// too. In cloud mode that "move" is not a write at all - the tombstone keeps its
// parentId and the tree resolves the maps to the folder above - which is what
// makes it one commit that cannot be left half-applied.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns } from './helpers/load-app-fns.mjs';
import {
  loadStore, gitlabNet, res, COMMITS, commits, actionsByPath, committed,
} from './helpers/cloudstore-harness.mjs';

const { folderTree } = loadFns(['folderTree', 'folderLookup'], {
  mapOrder: (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updated || 0) - (a.updated || 0),
  MAX_FOLDER_DEPTH: 10,
});

// The tree as pre-order lines, as in folder-tree.test.mjs.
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

// A repo with two folders (b inside a) and three maps: two in b, one in a.
const repo = () => ({
  '_folders.json': JSON.stringify([
    { id: 'a', name: 'A', parentId: null, updated: 1 },
    { id: 'b', name: 'B', parentId: 'a', updated: 1 },
  ]),
  '_index.json': JSON.stringify([
    { id: 'm1', title: 'One', updated: 3, folderId: 'b' },
    { id: 'm2', title: 'Two', updated: 2, folderId: 'b' },
    { id: 'm3', title: 'Three', updated: 1, folderId: 'a' },
  ]),
  'maps/m1.json': JSON.stringify({ id: 'm1', title: 'One', folderId: 'b' }),
  'maps/m2.json': JSON.stringify({ id: 'm2', title: 'Two', folderId: 'b' }),
  'maps/m3.json': JSON.stringify({ id: 'm3', title: 'Three', folderId: 'a' }),
});

describe('removeFolder - the maps move up by default', () => {
  test('one commit, one file, and a tombstone that remembers the parent', async () => {
    const { log, fetchImpl, state } = gitlabNet(repo());
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    assert.equal(await CloudStore.removeFolder('b'), 0, 'nothing is deleted');

    const c = commits(log);
    assert.equal(c.length, 1);
    assert.deepEqual(Object.keys(actionsByPath(c[0].body)), ['_folders.json'], 'no map and no index is written');
    const rows = JSON.parse(state.existing['_folders.json']);
    const b = rows.find(r => r.id === 'b');
    assert.ok(b.deletedAt > 0, 'the row becomes a tombstone');
    assert.equal(b.parentId, 'a', 'the parent is kept: it is where the maps are shown');
    assert.equal('maps/m1.json' in state.existing, true);
  });

  test('the tree then shows those maps, and child folders, in the folder above', async () => {
    const { fetchImpl } = gitlabNet(repo());
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await CloudStore.removeFolder('b');

    const tree = folderTree(await CloudStore.listFolders(), await CloudStore.list());
    assert.deepEqual(lines(tree), ['a:m1,m2,m3']);
  });

  test('a folder deleted on another device while this tab still shows it deletes once, quietly', async () => {
    const { log, fetchImpl } = gitlabNet({
      ...repo(),
      '_folders.json': JSON.stringify([
        { id: 'a', name: 'A', parentId: null, updated: 1 },
        { id: 'b', name: 'B', parentId: 'a', updated: 1, deletedAt: 2 },
      ]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;
    assert.equal(await CloudStore.removeFolder('b'), 0);
    assert.equal(commits(log).length, 0, 'already gone: nothing to write');
  });

  test('a delete the forge refuses leaves the folder, the index and the tombstones untouched', async () => {
    const session = new Map();
    const { fetchImpl } = gitlabNet(repo());
    const { CloudStore } = loadStore(fetchImpl, session);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    // Same repo, same session, but the forge now fails every commit with a 500 -
    // not a stale lock, so there is no merge-and-retry to hide behind.
    const broken = async (url, opt) => (opt && opt.method === 'POST' && url === COMMITS)
      ? res(500, { message: 'boom' }) : fetchImpl(url, opt);
    const { CloudStore: failing } = loadStore(broken, session);
    assert.equal(await failing.tryInit(), true);

    await assert.rejects(failing.removeFolder('b', { deleteMaps: true }), /500/);

    assert.deepEqual((await failing.listFolders()).map(f => [f.id, !!f.deletedAt]), [['a', false], ['b', false]]);
    assert.deepEqual((await failing.list()).map(m => m.id), ['m1', 'm2', 'm3'], 'no map is even locally hidden');
    assert.deepEqual(failing.deleted, [], 'and no tombstone was kept for a delete that did not happen');
  });
});

describe('removeFolder - deleteMaps takes the maps with it', () => {
  test('one commit: the maps filed directly in it, tombstoned and removed', async () => {
    const { log, fetchImpl, state } = gitlabNet({
      ...repo(),
      '_deleted.json': JSON.stringify(['old']),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    assert.equal(await CloudStore.removeFolder('b', { deleteMaps: true }), 2);

    const c = commits(log);
    assert.equal(c.length, 1, 'the folder and its maps land together, or not at all');
    assert.deepEqual(Object.keys(actionsByPath(c[0].body)).sort(),
      ['_deleted.json', '_folders.json', '_index.json', 'maps/m1.json', 'maps/m2.json']);
    assert.equal(actionsByPath(c[0].body)['maps/m1.json'].action, 'delete');
    assert.equal('maps/m1.json' in state.existing, false);
    assert.deepEqual(JSON.parse(state.existing['_deleted.json']).sort(), ['m1', 'm2', 'old'],
      'a tombstone each, so a device that still has them cannot resurrect them');
    assert.deepEqual(JSON.parse(state.existing['_index.json']).map(m => m.id), ['m3']);
    assert.equal(JSON.parse(state.existing['_folders.json']).find(r => r.id === 'b').deletedAt > 0, true);
  });

  test('maps in a child folder are not taken: the child moves up with its maps', async () => {
    const { fetchImpl, state } = gitlabNet(repo());
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');

    // `a` holds m3 directly; `b` (inside it) holds m1 and m2.
    assert.equal(await CloudStore.removeFolder('a', { deleteMaps: true }), 1, 'only the map filed directly in `a`');

    assert.equal('maps/m1.json' in state.existing, true);
    assert.equal('maps/m2.json' in state.existing, true);
    const tree = folderTree(await CloudStore.listFolders(), await CloudStore.list());
    assert.deepEqual(lines(tree), ['b:m1,m2'], 'b rises to the top level with its maps');
  });

  test('takes the maps the tree draws in the folder, including one filed in a deleted subfolder', async () => {
    // X holds C, and C was deleted earlier. A map filed in C is drawn inside X, so
    // "delete X and its maps" has to take it: filtering on `folderId === 'x'` left
    // it behind and it reappeared in X's parent instead.
    const { fetchImpl, state } = gitlabNet({
      '_folders.json': JSON.stringify([
        { id: 'x', name: 'X', parentId: null, updated: 1 },
        { id: 'c', name: 'C', parentId: 'x', updated: 1, deletedAt: 2 },
        { id: 'keep', name: 'Keep', parentId: null, updated: 1 },
      ]),
      '_index.json': JSON.stringify([
        { id: 'inC', title: 'In C', updated: 3, folderId: 'c' },
        { id: 'inX', title: 'In X', updated: 2, folderId: 'x' },
        { id: 'elsewhere', title: 'Elsewhere', updated: 1, folderId: 'keep' },
      ]),
      'maps/inC.json': JSON.stringify({ id: 'inC', title: 'In C', folderId: 'c' }),
      'maps/inX.json': JSON.stringify({ id: 'inX', title: 'In X', folderId: 'x' }),
      'maps/elsewhere.json': JSON.stringify({ id: 'elsewhere', title: 'Elsewhere', folderId: 'keep' }),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');

    // What the tree shows in X, before the delete.
    const before = folderTree(await CloudStore.listFolders(), await CloudStore.list());
    assert.deepEqual(lines(before), ['keep:elsewhere', 'x:inC,inX'], 'sorted by name: Keep, then X');

    assert.equal(await CloudStore.removeFolder('x', { deleteMaps: true }), 2);

    assert.equal('maps/inC.json' in state.existing, false, 'the map drawn in X goes with it');
    assert.equal('maps/inX.json' in state.existing, false);
    assert.equal('maps/elsewhere.json' in state.existing, true, 'a map in another folder stays');
    assert.deepEqual(JSON.parse(state.existing['_deleted.json']).sort(), ['inC', 'inX']);
  });

  test('a map already removed elsewhere is dropped from the batch, not fatal to it', async () => {
    // The index lists two maps for the folder, but only one file is still on the
    // forge: the other device's delete landed after this tab read the index. The
    // first commit is refused, the retry re-reads both paths, and the missing one
    // drops out instead of failing the folder delete.
    const { log, fetchImpl, state } = gitlabNet({
      '_folders.json': JSON.stringify([{ id: 'f', name: 'F', parentId: null, updated: 1 }]),
      '_index.json': JSON.stringify([
        { id: 'gone', title: 'Gone', updated: 2, folderId: 'f' },
        { id: 'here', title: 'Here', updated: 1, folderId: 'f' },
      ]),
      'maps/here.json': JSON.stringify({ id: 'here', title: 'Here', folderId: 'f' }),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    assert.equal(await CloudStore.removeFolder('f', { deleteMaps: true }), 2);

    const c = commits(log);
    assert.equal(c.length, 2, 'refused once on the path that is gone, then committed without it');
    const paths = Object.keys(actionsByPath(c[1].body)).sort();
    assert.deepEqual(paths, ['_deleted.json', '_folders.json', '_index.json', 'maps/here.json'],
      'the missing file is not in the retried batch');
    assert.deepEqual(JSON.parse(state.existing['_deleted.json']).sort(), ['gone', 'here'],
      'both ids stay tombstoned, so the one that is gone cannot come back');
  });

  test('the local backups of deleted maps go with them, so an offline copy cannot come back', async () => {
    const store = new Map([
      ['mindspark:backup:m1', '{"id":"m1"}'],
      ['mindspark:backup:m3', '{"id":"m3"}'],
    ]);
    const { fetchImpl } = gitlabNet(repo());
    const { CloudStore } = loadStore(fetchImpl, store);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');

    await CloudStore.removeFolder('b', { deleteMaps: true });

    assert.equal(store.has('mindspark:backup:m1'), false);
    assert.equal(store.has('mindspark:backup:m3'), true, 'a map that still exists keeps its backup');
  });
});
