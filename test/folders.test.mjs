// Folders are their own file (`_folders.json`), and a map names its folder by id.
// These tests cover the storage and merge rules; the tree they are rendered from
// has its own file (folder-tree.test.mjs) and the delete operation has its own
// (folder-delete.test.mjs).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst } from './helpers/load-app-fns.mjs';
import {
  loadStore, gitlabNet, net, res, only, b64, commits, committed, actionsByPath,
} from './helpers/cloudstore-harness.mjs';

const { mergeFolders, folderMoveError, folderTree } = loadFns(['mergeFolders', 'folderMoveError', 'folderLookup', 'folderTree', 'mapOrder'], { MAX_FOLDER_DEPTH: 10 });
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

// A move that a single write can see is wrong is refused, not stored: folderTree()
// can only flatten a bad chain, and flattening is not what the user asked for. The
// same three rules run on the server for POST /api/folders.
describe('folderMoveError - what a write refuses before it lands', () => {
  const kid = (id, parentId, over = {}) => folder(id, { parentId, ...over });
  const chain = n => { const out = []; for (let i = 1; i <= n; i++) out.push(kid('f' + i, i === 1 ? null : 'f' + (i - 1))); return out; };

  test('a folder cannot be filed inside itself', () => {
    assert.match(folderMoveError([folder('a')], 'a', 'a'), /inside itself/);
  });

  test('a folder cannot be filed inside its own subfolder, however deep', () => {
    const folders = [folder('a'), kid('b', 'a'), kid('c', 'b')];
    assert.match(folderMoveError(folders, 'a', 'b'), /own subfolders/);
    assert.match(folderMoveError(folders, 'a', 'c'), /own subfolders/);
  });

  test('a move that would close a loop through a third folder is refused', () => {
    // c is under b, b is under a, and the user drags a under c.
    assert.match(folderMoveError([folder('a'), kid('b', 'a'), kid('c', 'b')], 'a', 'c'), /own subfolders/);
  });

  test('a move past the depth limit is refused, counting the subtree being carried', () => {
    // f1..f9 are nine levels; moving f9 (with its child) under f9 is refused both
    // because it would close a loop and, one level up, because it would be too deep.
    const nine = chain(9);
    assert.match(folderMoveError(nine, 'f8', 'f9'), /own subfolders/);
    const twelve = chain(12);
    assert.match(folderMoveError(twelve, 'f12', 'f11'), /own subfolders|deep/);
    // A three-deep subtree carried under a folder at level 9 would end at level 12.
    const folds = chain(9).concat([kid('s1', 'f9'), kid('s2', 's1'), kid('s3', 's2')]);
    assert.match(folderMoveError(folds, 's1', 'f9'), /more than 10 levels/);
    // Under level 8 it would end at level 11: still one too many.
    const eight = chain(8).concat([folder('s1'), kid('s2', 's1'), kid('s3', 's2')]);
    assert.match(folderMoveError(eight, 's1', 'f8'), /more than 10 levels/);
    // Under level 7 it ends at level 10, which is the limit. Same numbers as the
    // server's test of FOLDER_DEPTH in test/server-http.test.mjs.
    const seven = chain(7).concat([folder('s1'), kid('s2', 's1'), kid('s3', 's2')]);
    assert.equal(folderMoveError(seven, 's1', 'f7'), null);
  });

  test('a move it allows is one the tree draws nested, not flattened', () => {
    // folderMoveError and folderTree must agree on where the limit is: a move let
    // through here and then drawn at the top level is what the check exists to stop.
    const deepest = node => node.children.length ? 1 + Math.max(...node.children.map(deepest)) : 1;
    for (let at = 1; at <= 9; at++) {
      const rows = chain(at).concat([folder('s1'), kid('s2', 's1'), kid('s3', 's2')]);
      const allowed = folderMoveError(rows, 's1', 'f' + at) === null;
      const moved = rows.map(f => f.id === 's1' ? { ...f, parentId: 'f' + at } : f);
      const { folders: roots } = folderTree(moved, []);
      const nested = roots.length === 1 && deepest(roots[0]) === at + 3;
      assert.equal(allowed, nested, `under level ${at}: allowed=${allowed}, drawn nested=${nested}`);
    }
  });

  test('a deleted parent is not a level: the folder is drawn in the live one above', () => {
    const rows = chain(7).concat([kid('dead', 'f7', { deletedAt: 5 }), folder('s1'), kid('s2', 's1'), kid('s3', 's2')]);
    assert.equal(folderMoveError(rows, 's1', 'dead'), null, 'drawn under f7, so it ends at level 10');
  });

  test('an ordinary move is allowed, including to the top level and through tombstones', () => {
    assert.equal(folderMoveError([folder('a'), kid('b', 'a'), folder('c')], 'c', 'a'), null);
    assert.equal(folderMoveError([folder('a'), kid('b', 'a')], 'b', null), null);
    // A tombstone in the chain is stepped over, so it does not count as a level.
    const withDead = [folder('a'), kid('dead', 'a', { deletedAt: 5 }), kid('b', 'dead')];
    assert.equal(folderMoveError(withDead, 'b', 'a'), null);
  });

  test('a loop that already exists in the data is not mistaken for a valid move', () => {
    assert.match(folderMoveError([kid('a', 'b'), kid('b', 'a'), folder('c')], 'c', 'a'), /loop/);
  });
});

// A host store (window.MINDSPARK_HOST) implements the six documented methods and
// nothing else, so the sidebar has to ask before offering folder controls.
describe('foldersSupported - only when the store has them', () => {
  const { foldersSupported } = loadFns(['foldersSupported'], {});
  const withStore = store => loadFns(['foldersSupported'], { Store: store }).foldersSupported();
  test('a store with the folder calls is supported', () => {
    assert.equal(withStore({ listFolders(){}, saveFolder(){}, removeFolder(){} }), true);
  });
  test('the documented host contract alone is not', () => {
    assert.equal(withStore({ list(){}, get(){}, save(){}, remove(){}, history(){}, version(){} }), false);
    assert.equal(foldersSupported(), false, 'and no store at all certainly is not');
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

  test('a rename keeps a move another device made, and a move keeps their rename', async () => {
    const { fetchImpl, state } = gitlabNet({
      '_folders.json': JSON.stringify([
        { id: 'f1', name: 'Work', parentId: null, updated: 10 },
        { id: 'f2', name: 'Later', parentId: null, updated: 10 },
        { id: 'f3', name: 'Archive', parentId: null, updated: 10 },
      ]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    // Another device files f1 under f2 after this tab read the list.
    state.existing['_folders.json'] = JSON.stringify([
      { id: 'f1', name: 'Work', parentId: 'f2', updated: 20 },
      { id: 'f2', name: 'Later', parentId: null, updated: 10 },
      { id: 'f3', name: 'Archive', parentId: null, updated: 10 },
    ]);
    state.last['_folders.json'] = 'C9';

    await CloudStore.saveFolder({ id: 'f1', name: 'Work 2026' });
    let rows = byId(JSON.parse(state.existing['_folders.json']));
    assert.deepEqual([rows.f1.name, rows.f1.parentId], ['Work 2026', 'f2'], 'the rename lands and the move stays');

    // And the other way round: they rename f3, this tab moves it.
    state.existing['_folders.json'] = JSON.stringify(Object.values(rows).map(r => (r.id === 'f3' ? { ...r, name: 'Old stuff', updated: Date.now() + 1000 } : r)));
    state.last['_folders.json'] = 'C10';
    await CloudStore.saveFolder({ id: 'f3', parentId: 'f2' });
    rows = byId(JSON.parse(state.existing['_folders.json']));
    assert.deepEqual([rows.f3.name, rows.f3.parentId], ['Old stuff', 'f2'], 'the move lands and the rename stays');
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

// GitHub has no commits endpoint: every mode above is one request per file there,
// in sequence, with each file carrying the sha it was read at. That path is a
// different branch of _commitFiles, so it gets its own stub rather than being
// assumed to follow from the GitLab one.
describe('the same operations over GitHub, where a write is one file at a time', () => {
  const REPO = 'https://api.github.com/repos/ada/mindspark-maps';
  function githubNet(existing = {}) {
    let n = 0;
    const shas = {};
    for (const p of Object.keys(existing)) shas[p] = 'S' + (++n) + '-' + p;
    const nn = net([
      [(m, u) => u === 'https://api.github.com/user', () => res(200, { id: 1, login: 'ada' })],
      [(m, u) => u === REPO, () => res(200, { name: 'mindspark-maps' })],
      [(m, u) => m === 'GET' && u.startsWith(REPO + '/contents/'),
        (m, u) => {
          const path = decodeURIComponent(u.slice((REPO + '/contents/').length).split('?')[0]);
          if (!(path in existing)) return res(404, {});
          return res(200, { content: b64(existing[path]), sha: shas[path], encoding: 'base64' });
        }],
      [(m, u) => (m === 'PUT' || m === 'POST') && u.startsWith(REPO + '/contents/'),
        (m, u, body) => {
          const path = decodeURIComponent(u.slice((REPO + '/contents/').length));
          if (body.sha && shas[path] && body.sha !== shas[path]) return res(409, { message: 'sha does not match' });
          if (body.sha && !(path in existing)) return res(404, { message: 'not found' });
          existing[path] = Buffer.from(body.content, 'base64').toString('utf8');
          shas[path] = 'S' + (++n) + '-' + path;
          return res(200, { content: { sha: shas[path] } });
        }],
      [(m, u) => m === 'DELETE' && u.startsWith(REPO + '/contents/'),
        (m, u, body) => {
          const path = decodeURIComponent(u.slice((REPO + '/contents/').length));
          if (!(path in existing)) return res(404, {});
          if (!body.sha) return res(422, { message: 'sha is required to delete a file' });
          if (body.sha !== shas[path]) return res(409, { message: 'sha does not match' });
          delete existing[path]; delete shas[path];
          return res(200, {});
        }],
      [(m, u) => u.startsWith(REPO + '/git/trees'), () => res(200, { tree: [] })],
    ]);
    return { ...nn, state: { existing, shas } };
  }

  test('creating a folder is one sha-less PUT, and renaming it carries the sha back', async () => {
    const { log, fetchImpl, state } = githubNet();
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('ghp_classic', 'github', null);
    log.length = 0;

    await CloudStore.saveFolder({ id: 'f1', name: 'Work' });
    let put = only(log, c => c.method === 'PUT' && c.url === REPO + '/contents/_folders.json');
    assert.equal(put.length, 1);
    assert.equal('sha' in put[0].body, false, 'a create carries no sha');

    const created = state.shas['_folders.json'];
    log.length = 0;
    await CloudStore.saveFolder({ id: 'f1', name: 'Work 2026' });
    put = only(log, c => c.method === 'PUT' && c.url === REPO + '/contents/_folders.json');
    assert.equal(put.length, 1);
    assert.equal(put[0].body.sha, created, 'the sha the previous write returned is used by the next one');
    assert.equal(JSON.parse(state.existing['_folders.json'])[0].name, 'Work 2026');
  });

  test('deleting a folder is one PUT and no DELETE at all', async () => {
    const { log, fetchImpl, state } = githubNet({
      '_folders.json': JSON.stringify([{ id: 'a', name: 'A', parentId: null, updated: 1 }, { id: 'b', name: 'B', parentId: 'a', updated: 1 }]),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('ghp_classic', 'github', null);
    log.length = 0;

    await CloudStore.removeFolder('b');

    assert.equal(only(log, c => c.method === 'DELETE').length, 0, 'no map file is touched');
    const put = only(log, c => c.method === 'PUT' && c.url === REPO + '/contents/_folders.json');
    assert.equal(put.length, 1);
    const rows = JSON.parse(state.existing['_folders.json']);
    assert.equal(rows.find(r => r.id === 'b').parentId, 'a');
    assert.ok(rows.find(r => r.id === 'b').deletedAt > 0);
  });

  test('deleting its maps sends a DELETE for each file, recovering the sha it never read', async () => {
    const { log, fetchImpl, state } = githubNet({
      '_folders.json': JSON.stringify([{ id: 'a', name: 'A', parentId: null, updated: 1 }]),
      '_index.json': JSON.stringify([{ id: 'm1', title: 'One', updated: 2, folderId: 'a' }]),
      'maps/m1.json': JSON.stringify({ id: 'm1', title: 'One', folderId: 'a' }),
    });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('ghp_classic', 'github', null);
    log.length = 0;

    assert.equal(await CloudStore.removeFolder('a', { deleteMaps: true }), 1);

    // The map was never opened in this tab, so its sha is unknown: the first
    // DELETE goes out without one, GitHub refuses it, and the recovery read fills
    // the sha in. That is the same path a single map delete already takes.
    const deletes = only(log, c => c.method === 'DELETE' && c.url === REPO + '/contents/maps/m1.json');
    assert.equal(deletes.length, 2, 'refused once without a sha, then sent with one');
    assert.equal(deletes[0].body.sha, null, 'the first attempt has no sha to send');
    assert.ok(deletes[1].body.sha);
    assert.equal('maps/m1.json' in state.existing, false);
    assert.deepEqual(JSON.parse(state.existing['_deleted.json']), ['m1']);
    assert.deepEqual(JSON.parse(state.existing['_index.json']), []);
    assert.ok(JSON.parse(state.existing['_folders.json'])[0].deletedAt > 0);
  });

  test('a map save files it in the index over GitHub too', async () => {
    const { log, fetchImpl, state } = githubNet({ '_index.json': '[]' });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('ghp_classic', 'github', null);
    log.length = 0;

    await CloudStore.save({ id: 'm1', title: 'Mine', folderId: 'f1' });

    assert.deepEqual(Object.keys(actionsOf(log)).sort(), ['_index.json', 'maps/m1.json']);
    assert.equal(JSON.parse(state.existing['_index.json'])[0].folderId, 'f1');
  });

  // The GitHub path writes one file per action, so "which files did this operation
  // touch" is read off the request log rather than a commit body.
  function actionsOf(log) {
    const out = {};
    for (const c of log) {
      if (!c.url.startsWith(REPO + '/contents/')) continue;
      if (c.method === 'GET') continue;
      out[decodeURIComponent(c.url.slice((REPO + '/contents/').length))] = c.method;
    }
    return out;
  }
});

describe('ServerStore - the same three calls, against the server API', () => {
  function harness(respond) {
    const calls = [];
    const fetch = async (url, opt = {}) => {
      calls.push({ url, method: opt.method || 'GET', body: opt.body ? JSON.parse(opt.body) : null });
      const [status, body] = respond(calls.at(-1));
      return { ok: status < 400, status, json: async () => body };
    };
    const ServerStore = loadConst('ServerStore', { fetch, appUrl: u => '/' + u, folderMoveError });
    return { ServerStore, calls };
  }

  test('reading folders is one GET, and a failed read surfaces instead of reading as none', async () => {
    const { ServerStore, calls } = harness(() => [200, [{ id: 'f1', name: 'Work', parentId: null, updated: 5 }]]);
    assert.deepEqual((await ServerStore.listFolders()).map(f => f.id), ['f1']);
    assert.deepEqual(calls, [{ url: '/api/folders', method: 'GET', body: null }]);

    // Same rule as ServerStore.list(): an empty list is a fact about the user's
    // folders, so a hiccup must not be reported as one.
    const { ServerStore: broken } = harness(() => [500, { error: 'boom' }]);
    await assert.rejects(broken.listFolders(), /500/);
  });

  test('a folder is created or moved with one POST, checked against the server\'s list first', async () => {
    const { ServerStore, calls } = harness(c => (c.method === 'GET' ? [200, []] : [201, { ok: true }]));
    await ServerStore.saveFolder({ id: 'f1', name: 'Work', parentId: null });
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST'], 'the move is checked against the list the server holds first');
    const post = calls.find(c => c.method === 'POST');
    assert.equal(post.url, '/api/folders');
    assert.deepEqual(
      { id: post.body.id, name: post.body.name, parentId: post.body.parentId },
      { id: 'f1', name: 'Work', parentId: null },
    );
    assert.equal(typeof post.body.updated, 'number', 'the row is sortable without a server clock');
  });

  test('a rename sends the name alone, so a stale tab cannot move the folder back', async () => {
    const { ServerStore, calls } = harness(c => (c.method === 'GET' ? [200, []] : [201, { ok: true }]));
    await ServerStore.saveFolder({ id: 'f1', name: 'Renamed' });
    assert.deepEqual(calls.map(c => c.method), ['POST'], 'a rename moves nothing, so there is nothing to check first');
    assert.equal('parentId' in calls[0].body, false, 'the parent is the server\'s to keep');

    calls.length = 0;
    await ServerStore.saveFolder({ id: 'f1', parentId: 'f2' });
    assert.equal('name' in calls.at(-1).body, false, 'and a move sends no name');
  });

  test('a refused folder write surfaces, and a bad move never reaches the server', async () => {
    const listed = [{ id: 'a', name: 'A', parentId: null, updated: 1 }, { id: 'b', name: 'B', parentId: 'a', updated: 1 }];
    const { ServerStore, calls } = harness(c => (c.method === 'GET' ? [200, listed] : [400, { error: 'nope' }]));
    await assert.rejects(ServerStore.saveFolder({ id: 'f1', name: 'x' }), /400/);

    calls.length = 0;
    await assert.rejects(ServerStore.saveFolder({ id: 'a', name: 'A', parentId: 'b' }), /own subfolders/);
    assert.equal(calls.some(c => c.method === 'POST'), false, 'the check runs before any write');
    await assert.rejects(ServerStore.saveFolder({ id: 'a', parentId: 'a' }), /inside itself/);
  });

  test('deleting asks the server to move by default, and reports what it took', async () => {
    const { ServerStore, calls } = harness(() => [200, { ok: true, moved: 3, deleted: 0 }]);
    assert.equal(await ServerStore.removeFolder('f1'), 0);
    assert.equal(calls[0].url, '/api/folders/f1', 'no query means move them up');

    const { ServerStore: taking, calls: takingCalls } = harness(() => [200, { ok: true, moved: 0, deleted: 2 }]);
    assert.equal(await taking.removeFolder('f1', { deleteMaps: true }), 2);
    assert.equal(takingCalls[0].url, '/api/folders/f1?deleteMaps=1');
  });

  test('a folder another tab already deleted is not an error, as in cloud mode', async () => {
    const { ServerStore } = harness(() => [404, { error: 'not found' }]);
    assert.equal(await ServerStore.removeFolder('gone'), 0);
    const { ServerStore: failing } = harness(() => [500, { error: 'boom' }]);
    await assert.rejects(failing.removeFolder('f1'), /500/, 'a real failure still surfaces');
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

describe('a _folders.json that cannot be read is never written over', () => {
  // Nothing else in the repo holds folder names and nesting, so writing over a
  // damaged copy used to keep only the folder being written.
  const damaged = '{"id":"f1","name":"Work"';                  // a hand edit gone wrong

  test('the list says it cannot answer, and no folder write goes out', async () => {
    const { log, fetchImpl, state } = gitlabNet({ '_folders.json': damaged });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await assert.rejects(CloudStore.listFolders(), e => e.unreadable === '_folders.json' && /could not be read/.test(e.message),
      'not an empty list: every map would be drawn at the top level as if that were the truth');
    log.length = 0;

    await assert.rejects(CloudStore.saveFolder({ id: 'f2', name: 'New' }), /could not be read/);
    await assert.rejects(CloudStore.saveFolder({ id: 'f1', name: 'Renamed' }), /could not be read/);
    assert.equal(commits(log).length, 0, 'nothing is written');
    assert.equal(state.existing['_folders.json'], damaged, 'the file is as the user left it');
  });

  test('a folder delete is refused the same way', async () => {
    const { log, fetchImpl, state } = gitlabNet({ '_folders.json': damaged });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    CloudStore.folders = [{ id: 'f1', name: 'Work', parentId: null, updated: 1 }];   // a copy read before the damage
    log.length = 0;
    await assert.rejects(CloudStore.removeFolder('f1'), /could not be read/);
    assert.equal(commits(log).length, 0);
    assert.equal(state.existing['_folders.json'], damaged);
  });

  test('once the file reads again, folder writes go through', async () => {
    const { fetchImpl, state } = gitlabNet({ '_folders.json': damaged });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    state.existing['_folders.json'] = JSON.stringify([{ id: 'f1', name: 'Work', parentId: null, updated: 1 }]);
    state.last['_folders.json'] = 'C5';

    await CloudStore.saveFolder({ id: 'f2', name: 'New' });
    const rows = byId(JSON.parse(state.existing['_folders.json']));
    assert.deepEqual(Object.keys(rows).sort(), ['f1', 'f2'], 'the repaired folder is kept, the new one added');
    assert.deepEqual((await CloudStore.listFolders()).map(f => f.id).sort(), ['f1', 'f2']);
  });

  test('an unreadable index does not stop maps from saving: the map files rebuild it', async () => {
    const { fetchImpl } = gitlabNet({ '_index.json': 'not json' });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    await CloudStore.save({ id: 'm1', title: 'Mine' });
    assert.deepEqual((await CloudStore.list()).map(m => m.id), ['m1']);
  });

  test('signing out forgets which files could not be read', async () => {
    const { fetchImpl } = gitlabNet({ '_folders.json': damaged });
    const { CloudStore } = loadStore(fetchImpl);
    await CloudStore.login('glpat-secret', 'gitlab', 'https://gitlab.com');
    assert.equal(CloudStore.unreadable.has('_folders.json'), true);
    CloudStore.logout();
    assert.equal(CloudStore.unreadable.size, 0, 'the next account starts from its own files');
  });
});
