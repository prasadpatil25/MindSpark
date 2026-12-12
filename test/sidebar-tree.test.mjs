// The sidebar tree: what rows are drawn, at what level, and what a folded folder
// hides. The DOM is browser-only, but this shape is not, so the nesting and the
// aria numbers are checked here rather than by eye.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, extractFunction } from './helpers/load-app-fns.mjs';

const { sidebarView, folderTree, folderLookup, sideTreeHtml, takeStoredFolder } = loadFns(
  ['sidebarView', 'folderTree', 'folderLookup', 'mapOrder', 'sideTreeHtml', 'sideRowHtml', 'escapeHtml', 'takeStoredFolder'],
  { MAX_FOLDER_DEPTH: 10 },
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
  // The delete itself needs a store and the save queue, so what is pinned here
  // is that both copies this tab holds take the store's folder: a held save
  // before it goes back out, and the open map, whose next edit would save it.
  test('deleteFolderEverywhere settles the held saves and the open map', () => {
    const src = extractFunction('deleteFolderEverywhere');
    assert.match(src, /takeStoredFolder\(t, stored\)[^\n]*_runSave\(t\)/, 'before the held save is sent');
    assert.match(src, /takeStoredFolder\(map, stored\)/, 'and on the open map');
  });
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
