// The sidebar tree: what rows are drawn, at what level, and what a folded folder
// hides. The DOM is browser-only, but this shape is not, so the nesting and the
// aria numbers are checked here rather than by eye.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst, extractFunction } from './helpers/load-app-fns.mjs';

const { sidebarView, folderTree, folderLookup, sideTreeHtml, takeStoredFolder } = loadFns(
  ['sidebarView', 'folderTree', 'folderLookup', 'mapOrder', 'sideTreeHtml', 'sideRowHtml', 'escapeHtml', 'safeColor', 'takeStoredFolder'],
  { MAX_FOLDER_DEPTH: 10, SAFE_COLOR_RE: loadConst('SAFE_COLOR_RE') },
);

// Pre-order lines, as "id@level" with a folded folder marked: "a@1! / a/b@2 / a:m@2".
function lines(nodes) {
  const out = [];
  const walk = (node, prefix) => {
    const path = prefix ? prefix + '/' + node.id : node.id;
    out.push(path + '@' + node.level + (node.kind === 'folder' && !node.expanded ? '!' : ''));
    for (const child of node.children) walk(child, path);
  };
  for (const n of nodes) walk(n, '');
  return out;
}

const folder = (id, over = {}) => ({ id, name: 'F ' + id, parentId: null, updated: 100, ...over });
const map = (id, folderId, over = {}) => ({ id, title: 'M ' + id, updated: 100, ...(folderId ? { folderId } : {}), ...over });
const tree = (folders, maps) => folderTree(folders, maps);
const none = () => false;

describe('sidebarView - nesting and levels', () => {
  test('folders come before the maps inside them, and the level counts from one', () => {
    const view = sidebarView(tree(
      [folder('a'), folder('b', { parentId: 'a' })],
      [map('m1', 'a'), map('m2', 'b'), map('loose')],
    ), none, null);
    assert.deepEqual(lines(view), ['a@1', 'a/b@2', 'a/b/m2@3', 'a/m1@2', 'loose@1']);
  });

  test('a map filed in a deleted folder is drawn where the tree puts it', () => {
    const view = sidebarView(tree(
      [folder('a'), folder('dead', { parentId: 'a', deletedAt: 5 })],
      [map('m1', 'dead')],
    ), none, null);
    assert.deepEqual(lines(view), ['a@1', 'a/m1@2'], 'under the live folder above it');
  });

  test('a map in no folder sits at the top level, after the folders', () => {
    const view = sidebarView(tree([folder('a')], [map('m1'), map('m2', 'a')]), none, null);
    assert.deepEqual(lines(view), ['a@1', 'a/m2@2', 'm1@1']);
  });
});

describe('sidebarView - what a fold hides', () => {
  test('a collapsed folder keeps its children, so unfolding it in place has rows to show', () => {
    const view = sidebarView(tree(
      [folder('a'), folder('b', { parentId: 'a' })],
      [map('m1', 'a'), map('m2', 'b')],
    ), id => id === 'a', null);
    // The class hides them; leaving them out made a folder folded when the list
    // was drawn (after a reload, say) impossible to open by click or key.
    assert.deepEqual(lines(view), ['a@1!', 'a/b@2', 'a/b/m2@3', 'a/m1@2']);
    assert.equal(view[0].hasKids, true);
    assert.equal(view[0].expanded, false);
  });

  test('a leaf folder is not markable as expandable', () => {
    const view = sidebarView(tree([folder('empty')], []), none, null);
    assert.equal(view[0].hasKids, false);
    assert.equal(view[0].expanded, true, 'a leaf is never folded');
    const kept = sidebarView(tree([folder('empty')], []), () => true, null);
    assert.equal(kept[0].expanded, true, 'not even when a fold for it is still saved');
  });

  test('folding a child leaves its parent open', () => {
    const view = sidebarView(tree(
      [folder('a'), folder('b', { parentId: 'a' })],
      [map('m1', 'b')],
    ), id => id === 'b', null);
    assert.deepEqual(lines(view), ['a@1', 'a/b@2!', 'a/b/m1@3']);
  });

  test('the drawn markup puts a folded folder\'s rows in its group, behind the collapsed class', () => {
    const html = sideTreeHtml(sidebarView(tree([folder('a')], [map('m1', 'a')]), id => id === 'a', null));
    const li = html.indexOf('data-folder="a"');
    assert.match(html.slice(html.lastIndexOf('<li', li), li), /class="ol-node side-folder collapsed"/);
    assert.match(html, /aria-expanded="false"/);
    assert.ok(html.indexOf('<ul class="ol-sub" role="group">') > li, 'the group is drawn');
    assert.ok(html.indexOf('data-map="m1"') > li, 'with the map inside it');
  });
});

describe('a folder delete: the folder a surviving map is filed in', () => {
  test('this tab\'s copy takes the folder the store filed it in', () => {
    const copy = { id: 'm1', folderId: 'gone', title: 'kept' };
    takeStoredFolder(copy, { id: 'm1', folderId: 'parent' });
    assert.deepEqual(copy, { id: 'm1', folderId: 'parent', title: 'kept' });
  });
  test('a map the store moved to the top level loses its folder here too', () => {
    const copy = { id: 'm1', folderId: 'gone' };
    takeStoredFolder(copy, { id: 'm1' });
    assert.equal('folderId' in copy, false);
  });
  // What the delete does with the copies this tab holds is run against the save
  // queue in delete-and-shared-saves.test.mjs.
});

describe('sidebarView - row state', () => {
  test('the open map is the active row, wherever it is filed', () => {
    const view = sidebarView(tree([folder('a')], [map('m1', 'a'), map('m2')]), none, 'm1');
    const active = [];
    const walk = n => { if (n.active) active.push(n.id); n.children.forEach(walk); };
    view.forEach(walk);
    assert.deepEqual(active, ['m1']);
  });

  test('a pinned map keeps its pin, so the row can show it', () => {
    const view = sidebarView(tree([], [map('m1', null, { pinned: true })]), none, null);
    assert.equal(view[0].pinned, true);
    assert.equal(view[0].kind, 'map');
  });

  test('a row without a title or a name still has a label', () => {
    const view = sidebarView(tree([folder('a', { name: '' })], [map('m1', 'a', { title: '' })]), none, null);
    assert.equal(view[0].label, 'Folder');
    assert.equal(view[0].children[0].label, 'Untitled');
  });
});

describe('the folder list the sidebar draws', () => {
  // `_foldersCache` lives outside the function, so the harness exposes it.
  function loader(Store, toast = () => {}) {
    return new Function('Store', 'console', 'toast', `
      let _foldersCache = [], _foldersUnreadableSaid = false;
      ${extractFunction('foldersSupported')}
      ${extractFunction('sideLoadFolders')}
      return { sideLoadFolders, get cache() { return _foldersCache; } };`)(Store, { warn() {} }, toast);
  }

  test('is read on every refresh, so a folder made in another tab appears', async () => {
    let rows = [{ id: 'f1' }];
    let reads = 0;
    const l = loader({ listFolders: async () => { reads++; return rows; }, saveFolder() {} });
    await l.sideLoadFolders();
    rows = [{ id: 'f1' }, { id: 'f2' }];            // another tab, or a new session
    await l.sideLoadFolders();
    assert.equal(reads, 2);
    assert.deepEqual(l.cache.map(f => f.id), ['f1', 'f2']);
  });

  test('a failed read keeps the last list that worked', async () => {
    let fail = false;
    const l = loader({ listFolders: async () => { if (fail) throw new Error('offline'); return [{ id: 'f1' }]; }, saveFolder() {} });
    await l.sideLoadFolders();
    fail = true;
    await l.sideLoadFolders();
    assert.deepEqual(l.cache.map(f => f.id), ['f1'], 'drawing no folders would draw every map at the top level');
  });

  test('refreshList reads the folders alongside the maps, not after them', () => {
    const src = extractFunction('refreshList');
    assert.ok(src.indexOf('sideLoadFolders()') < src.indexOf('Store.list()'), 'started before the map list is awaited');
  });

  test('a folder file that cannot be read is said once, and again only after it was fixed and broke anew', async () => {
    const said = [];
    let broken = true;
    const unreadable = Object.assign(new Error('Your repository\'s _folders.json could not be read'), { unreadable: '_folders.json' });
    const l = loader({ listFolders: async () => { if (broken) throw unreadable; return [{ id: 'f1' }]; }, saveFolder() {} }, m => said.push(m));
    await l.sideLoadFolders();
    await l.sideLoadFolders();
    assert.equal(said.length, 1, 'every redraw reads the folders; the user hears it once');
    broken = false; await l.sideLoadFolders();
    broken = true; await l.sideLoadFolders();
    assert.equal(said.length, 2);
  });

  test('a read that merely failed (offline) is not announced', async () => {
    const said = [];
    const l = loader({ listFolders: async () => { throw new Error('offline'); }, saveFolder() {} }, m => said.push(m));
    await l.sideLoadFolders();
    assert.deepEqual(said, []);
  });
});

describe('the counts and the move targets read one folder index', () => {
  const folders = [
    { id: 'a', name: 'A', parentId: null, updated: 1 },
    { id: 'b', name: 'B', parentId: 'a', updated: 1 },
    { id: 'gone', name: 'Gone', parentId: 'b', updated: 1, deletedAt: 2 },
    { id: 'c', name: 'C', parentId: null, updated: 1 },
  ];

  test('a folder counts the maps drawn in it, a deleted subfolder\'s included', () => {
    const { sideMapCounts } = loadFns(['sideMapCounts'], {});
    const counts = sideMapCounts(folderTree(folders, [map('m1', 'a'), map('m2', 'b'), map('m3', 'gone'), map('m4')]));
    assert.deepEqual([...counts].sort(), [['a', 1], ['b', 2]], 'm3 is drawn in b, so "Delete b and its maps" takes it');
  });

  test('listing where a folder may go builds the index once, not once per folder', () => {
    const real = loadFns(['folderLookup'], { MAX_FOLDER_DEPTH: 10 }).folderLookup;
    let built = 0;
    const { moveTargets } = loadFns(['moveTargets', 'folderTree', 'folderMoveError', 'mapOrder'], {
      folderLookup: f => { built++; return real(f); },
      _foldersCache: folders, _sideEntries: new Map(), MAX_FOLDER_DEPTH: 10,
    });
    const targets = moveTargets('folder', 'a');
    assert.equal(built, 1);
    assert.deepEqual(targets.map(t => t.id), ['c'], 'not itself, not its own subfolder, not where it is');
    assert.deepEqual(moveTargets('folder', 'b').map(t => t.id), [null, 'c'], 'and the answers are the ones a fresh index gives');
  });
});
