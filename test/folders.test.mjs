// Folders are their own file (`_folders.json`), and a map names its folder by id.
// These tests cover the storage and merge rules; the tree they are rendered from
// has its own file (folder-tree.test.mjs) and the delete operation has its own
// (folder-delete.test.mjs).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst } from './helpers/load-app-fns.mjs';
import {
  loadStore, gitlabNet, commits, committed, actionsByPath,
} from './helpers/cloudstore-harness.mjs';

const { mergeFolders } = loadFns(['mergeFolders']);
const folder = (id, over = {}) => ({ id, name: 'folder ' + id, parentId: null, updated: 100, ...over });
const byId = rows => Object.fromEntries(rows.map(f => [f.id, f]));

describe('mergeFolders - one row per id, and a delete is final', () => {
  test('a tombstone beats a newer live row, so a delete cannot be undone by a clock', () => {
    const mine = [folder('a', { updated: 999, deletedAt: 500 })];
    const theirs = [folder('a', { updated: 4000, name: 'renamed' })];
    assert.equal(byId(mergeFolders(mine, theirs)).a.deletedAt, 500);
    // ... and the other way round: a stale live copy must not undo the delete either.
    assert.equal(byId(mergeFolders(theirs, mine)).a.deletedAt, 500);
  });

  test('the newer live row wins, so a rename is never lost to a stale copy', () => {
    const mine = [folder('a', { updated: 200, name: 'mine' })];
    const theirs = [folder('a', { updated: 100, name: 'theirs' })];
    assert.equal(byId(mergeFolders(mine, theirs)).a.name, 'mine');
    assert.equal(byId(mergeFolders([folder('a', { updated: 50, name: 'old' })], theirs)).a.name, 'theirs');
  });

  test('a move merges like a rename: the row is replaced whole, parent included', () => {
    const merged = mergeFolders(
      [folder('a', { updated: 300, parentId: 'p2' })],
      [folder('a', { updated: 100, parentId: 'p1' })],
    );
    assert.deepEqual(merged.map(f => [f.id, f.parentId]), [['a', 'p2']]);
  });

  test('ids only one side has survive, and rows without an id are dropped', () => {
    const merged = byId(mergeFolders([folder('a'), null, { name: 'no id' }], [folder('b')]));
    assert.deepEqual(Object.keys(merged).sort(), ['a', 'b']);
  });
});

describe('_folders.json - one file, one commit', () => {
  test('creating a folder writes the file and nothing else', async () => {
    const { log, fetchImpl, state } = gitlabNet();
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    await CloudStore.saveFolder({ id: 'f1', name: 'Work' });

    const c = commits(log);
    assert.equal(c.length, 1, 'a rename or a move is one commit');
    assert.equal(c[0].body.commit_message, 'MindSpark: update _folders.json');
    assert.deepEqual(Object.keys(actionsByPath(c[0].body)), ['_folders.json'], 'no map is touched');
    const rows = JSON.parse(state.existing['_folders.json']);
    assert.deepEqual(rows.map(r => [r.id, r.name, r.parentId]), [['f1', 'Work', null]]);
    assert.ok(rows[0].updated > 0);
  });

  test('naming and filing the same folder again updates its row in place', async () => {
    const { fetchImpl, state } = gitlabNet();
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await CloudStore.saveFolder({ id: 'f1', name: 'Work' });
    await CloudStore.saveFolder({ id: 'f2', name: 'Later' });
    await CloudStore.saveFolder({ id: 'f1', name: 'Work 2026', parentId: 'f2' });

    const rows = JSON.parse(state.existing['_folders.json']);
    assert.deepEqual(rows.map(r => [r.id, r.name, r.parentId]).sort(), [['f1', 'Work 2026', 'f2'], ['f2', 'Later', null]]);
  });

  test('a folder cannot be filed inside itself', async () => {
    const { fetchImpl } = gitlabNet();
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await assert.rejects(CloudStore.saveFolder({ id: 'f1', name: 'x', parentId: 'f1' }), /inside itself/);
  });

  test('a folder deleted on another device is not resurrected by a stale rename', async () => {
    const { log, fetchImpl, state } = gitlabNet({
      '_folders.json': JSON.stringify([{ id: 'f1', name: 'Work', parentId: null, updated: 10, deletedAt: 20 }]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    await assert.rejects(CloudStore.saveFolder({ id: 'f1', name: 'Renamed' }), /deleted on another device/);
    assert.equal(commits(log).length, 0, 'nothing is written for a folder that is gone');
    assert.equal(JSON.parse(state.existing['_folders.json'])[0].deletedAt, 20, 'the tombstone stands');
  });

  test('a refused write is re-read and merged: another device\'s folder survives', async () => {
    const { log, fetchImpl, state } = gitlabNet();
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await CloudStore.saveFolder({ id: 'f1', name: 'Mine' });
    // Another device creates its own folder in the window between our re-read and
    // our commit, which is the only case merge-on-write cannot see in advance.
    state.interpose = () => {
      state.existing['_folders.json'] = JSON.stringify([
        { id: 'f1', name: 'Mine', parentId: null, updated: 1 },
        { id: 'other', name: 'Theirs', parentId: null, updated: 2 },
      ]);
      state.last['_folders.json'] = 'C7';
    };
    log.length = 0;

    await CloudStore.saveFolder({ id: 'f1', name: 'Renamed' });

    const c = commits(log);
    assert.equal(c.length, 2, 'first commit refused as stale, second carries the merge');
    const rows = byId(JSON.parse(Buffer.from(actionsByPath(c[1].body)['_folders.json'].content, 'base64').toString('utf8')));
    assert.deepEqual(Object.keys(rows).sort(), ['f1', 'other']);
    assert.equal(rows.f1.name, 'Renamed', 'our rename still lands');
    assert.equal(rows.other.name, 'Theirs', 'and their folder is not dropped');
  });
});

describe('a map names its folder, and the index copies it', () => {
  test('save() writes folderId into the index entry', async () => {
    const { log, fetchImpl, state } = gitlabNet({ '_index.json': '[]' });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    log.length = 0;

    await CloudStore.save({ id: 'm1', title: 'Mine', folderId: 'f1' });

    const c = commits(log);
    assert.equal(c.length, 1);
    const idx = committed(c[0].body, '_index.json');
    assert.deepEqual(idx.map(m => [m.id, m.folderId]), [['m1', 'f1']]);
    assert.equal(JSON.parse(state.existing['maps/m1.json']).folderId, 'f1', 'the map itself carries it, like pinned');
  });

  test('moving a map to the top level rewrites the index, and a plain autosave does not', async () => {
    const { log, fetchImpl } = gitlabNet({ '_index.json': '[]' });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await CloudStore.save({ id: 'm1', title: 'Mine', folderId: 'f1' });
    log.length = 0;

    await CloudStore.save({ id: 'm1', title: 'Mine' });                 // moved out
    let c = commits(log);
    assert.equal(c.length, 1);
    assert.equal('folderId' in committed(c[0].body, '_index.json')[0], false);

    log.length = 0;
    await CloudStore.save({ id: 'm1', title: 'Mine', folderId: null });  // nothing changed
    c = commits(log);
    assert.deepEqual(Object.keys(actionsByPath(c[0].body)), ['maps/m1.json'], 'no index write for an unrelated save');
  });

  test('an orphan restored from a map file keeps the folder it was filed in', async () => {
    const { fetchImpl } = gitlabNet({ 'maps/lost.json': JSON.stringify({ id: 'lost', title: 'Lost', folderId: 'f9' }) });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    const orphans = await CloudStore.orphanMaps();
    assert.deepEqual(orphans.map(o => [o.id, o.folderId]), [['lost', 'f9']]);
  });
});

describe('ServerStore - the same three calls, against the server API', () => {
  function harness(respond) {
    const calls = [];
    const fetch = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', body: opt.body ? JSON.parse(opt.body) : null });
      const [status, body] = respond(calls.at(-1));
      return { ok: status < 400, status, json: async () => body };
    };
    const ServerStore = loadConst('ServerStore', { fetch, appUrl: u => '/' + u });
    return { ServerStore, calls };
  }

  test('reading folders is one GET, and a failure is an empty list rather than a broken boot', async () => {
    const { ServerStore, calls } = harness(() => [200, [{ id: 'f1', name: 'Work', parentId: null, updated: 5 }]]);
    assert.deepEqual((await ServerStore.listFolders()).map(f => f.id), ['f1']);
    assert.deepEqual(calls, [{ url: '/api/folders', method: 'GET', body: null }]);

    const { ServerStore: broken } = harness(() => [500, { error: 'boom' }]);
    assert.deepEqual(await broken.listFolders(), []);
  });

  test('a folder is created or moved with one POST carrying the whole row', async () => {
    const { ServerStore, calls } = harness(() => [201, { ok: true }]);
    await ServerStore.saveFolder({ id: 'f1', name: 'Work' });
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, '/api/folders');
    assert.deepEqual(
      { id: calls[0].body.id, name: calls[0].body.name, parentId: calls[0].body.parentId },
      { id: 'f1', name: 'Work', parentId: null },
    );
    assert.equal(typeof calls[0].body.updated, 'number', 'the row is sortable without a server clock');
  });

  test('a refused folder write surfaces, and a folder cannot be filed in itself', async () => {
    const { ServerStore } = harness(() => [400, { error: 'missing or unusable folder id' }]);
    await assert.rejects(ServerStore.saveFolder({ id: 'f1', name: 'x' }), /400/);
    await assert.rejects(ServerStore.saveFolder({ id: 'f1', parentId: 'f1' }), /inside itself/);
  });

  test('deleting asks the server to move by default, and reports what it took', async () => {
    const { ServerStore, calls } = harness(() => [200, { ok: true, moved: 3, deleted: 0 }]);
    assert.equal(await ServerStore.removeFolder('f1'), 0);
    assert.equal(calls[0].url, '/api/folders/f1', 'no query means move them up');

    const { ServerStore: taking, calls: takingCalls } = harness(() => [200, { ok: true, moved: 0, deleted: 2 }]);
    assert.equal(await taking.removeFolder('f1', { deleteMaps: true }), 2);
    assert.equal(takingCalls[0].url, '/api/folders/f1?deleteMaps=1');
  });
});

describe('signed in, the store holds what the repo holds', () => {
  test('login() reads _folders.json, and a missing file is an empty list', async () => {
    const { fetchImpl } = gitlabNet({
      '_folders.json': JSON.stringify([{ id: 'f1', name: 'Work', parentId: null, updated: 5 }]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    assert.deepEqual((await CloudStore.listFolders()).map(f => f.id), ['f1']);

    const { fetchImpl: bare } = gitlabNet();
    const { CloudStore: empty } = loadStore(bare);
    await empty.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    assert.deepEqual(await empty.listFolders(), []);
  });

  test('a sign-out forgets the folders along with the rest of the session', async () => {
    const { fetchImpl } = gitlabNet({
      '_folders.json': JSON.stringify([{ id: 'f1', name: 'Work', parentId: null, updated: 5 }]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    CloudStore._forgetSession();
    assert.deepEqual(CloudStore.folders, []);
    assert.equal(CloudStore.foldersSha, null);
  });
});
