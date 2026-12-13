// The sidebar tree's keyboard behaviour, and the aria state its rows carry.
//
// The keys themselves are treeKeydown(), the same function the outline dock uses
// (test/outline-keys.test.mjs checks its walk against the plain definition). What
// is checked here is the sidebar's half: what a row means to it, and that the
// markup a screen reader gets is the state the view computed.
import { readFileSync } from 'node:fs';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, loadConst, extractFunction } from './helpers/load-app-fns.mjs';
import { El, row, group, keyEvent } from './helpers/fake-tree-dom.mjs';

// a
//   b
//   c
//     d
// e
function fixture() {
  const top = group('ol-tree');
  const a = row('a'); top.append(a);
  const subA = group('ol-sub'); a.append(subA);
  const b = row('b'); subA.append(b);
  const c = row('c'); subA.append(c);
  const subC = group('ol-sub'); c.append(subC);
  const d = row('d'); subC.append(d);
  const e = row('e'); top.append(e);
  return { top, a, b, c, d, e };
}

// A pane whose querySelector('.ol-tree') finds the top group, as the real one does.
function pane(top) {
  return { querySelector: sel => (sel === '.ol-tree' ? top : null) };
}

function run(acts, key, target, currentTarget) {
  const { treeKeydown } = loadFns(['treeKeydown', 'olOpenKids', 'olParentRow', 'olLastVisible', 'olNextRow', 'olPrevRow'], {});
  const e = keyEvent(key, target, currentTarget || pane(acts.paneTop));
  let folded = [];
  const recorder = {
    isFolded: li => !!li.cls.has('collapsed'),
    fold: (li, on) => { folded.push([li.dataset.row, on]); li.classList.toggle('collapsed', on); },
    focus: li => { acts.focused.push(li.dataset.row); },
    activate: li => { acts.activated.push(li.dataset.row); },
  };
  treeKeydown(e, currentTarget || pane(acts.paneTop), { ...recorder, ...acts.override });
  return { e, folded };
}

describe('treeKeydown over the sidebar tree', () => {
  test('Down, Up, Home and End move to the row the definition names', () => {
    const f = fixture();
    const acts = { paneTop: f.top, focused: [], activated: [] };
    const at = target => {
      acts.focused.length = 0;
      const { e } = run(acts, target.key, f[target.from], pane(f.top));
      return { moved: acts.focused[0] || null, handled: e.defaultPrevented };
    };
    assert.equal(at({ key: 'ArrowDown', from: 'a' }).moved, 'b');
    assert.equal(at({ key: 'ArrowDown', from: 'd' }).moved, 'e');
    assert.equal(at({ key: 'ArrowUp', from: 'b' }).moved, 'a');
    assert.equal(at({ key: 'ArrowUp', from: 'e' }).moved, 'd', 'Up from a last row lands on the deepest visible row above');
    assert.equal(at({ key: 'Home', from: 'd' }).moved, 'a');
    assert.equal(at({ key: 'End', from: 'a' }).moved, 'e');
    assert.equal(at({ key: 'ArrowDown', from: 'e' }).moved, null, 'the last row has nowhere to go');
    assert.equal(at({ key: 'ArrowDown', from: 'e' }).handled, true, 'and the key is still consumed');
  });

  test('Right steps into an open branch, Left steps out; on a closed one they fold and unfold', () => {
    const f = fixture();
    const acts = { paneTop: f.top, focused: [], activated: [] };
    const go = (key, from) => {
      acts.focused.length = 0;
      const { folded } = run(acts, key, f[from], pane(f.top));
      return { moved: acts.focused[0] || null, folded };
    };
    assert.equal(go('ArrowRight', 'a').moved, 'b', 'an open branch is entered');
    assert.equal(go('ArrowRight', 'b').moved, null, 'a leaf has nothing to enter');
    assert.equal(go('ArrowLeft', 'd').moved, 'c', 'Left on a child goes to its parent');
    assert.deepEqual(go('ArrowLeft', 'c').folded, [['c', true]], 'Left on an open branch folds it');
    f.c.classList.add('collapsed');
    const open = go('ArrowRight', 'c');
    assert.deepEqual(open.folded, [['c', false]], 'Right on a folded branch unfolds it');
    assert.equal(open.moved, null, 'and does not also step into it');
  });

  test('Enter and Space activate the row', () => {
    const f = fixture();
    for (const key of ['Enter', ' ']) {
      const acts = { paneTop: f.top, focused: [], activated: [] };
      run(acts, key, f.b, pane(f.top));
      assert.deepEqual(acts.activated, ['b'], key);
    }
  });

  test('modifier combos and events from a child element are left alone', () => {
    const f = fixture();
    const acts = { paneTop: f.top, focused: [], activated: [] };
    const { treeKeydown, olOpenKids, olParentRow, olLastVisible, olNextRow, olPrevRow } =
      loadFns(['treeKeydown', 'olOpenKids', 'olParentRow', 'olLastVisible', 'olNextRow', 'olPrevRow'], {});
    const mods = { isFolded: () => false, fold: () => {}, focus: () => {}, activate: () => {} };
    const e1 = keyEvent('ArrowDown', f.a, pane(f.top), { ctrlKey: true });
    treeKeydown(e1, pane(f.top), mods);
    assert.equal(e1.defaultPrevented, false, 'Ctrl+ArrowDown belongs to something else');
    const inner = new El('span');
    f.a.append(inner);
    const e2 = keyEvent('ArrowDown', inner, pane(f.top));
    treeKeydown(e2, pane(f.top), mods);
    assert.equal(e2.defaultPrevented, false, 'the row itself is the focus target, not its children');
  });
});

describe('the sidebar half: what a row means', () => {
  const SIDE_FOLDS_KEY = 'mindspark:folderFolds';
  function storage(initial = {}) {
    const m = new Map(Object.entries(initial));
    return {
      getItem: k => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: k => m.delete(k),
      get raw() { return m; },
    };
  }
  const side = (localStorage, map, onLoad) => loadFns(
    ['olSetFolded', 'sideFolds', 'sideFoldsSave', 'sideFoldRow', 'sideActivateRow'],
    { SIDE_FOLDS_KEY, localStorage, map, loadMap: onLoad },
  );

  test('folding a folder toggles the class, the aria state and the saved preference', () => {
    const localStorage = storage();
    const { sideFoldRow } = side(localStorage, null, () => {});
    const li = row('f1', 'ol-node side-folder');
    li.dataset = { folder: 'f1' };
    li.setAttribute('aria-expanded', 'true');
    sideFoldRow(li);
    assert.equal(li.cls.has('collapsed'), true);
    assert.equal(li.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(JSON.parse(localStorage.getItem(SIDE_FOLDS_KEY)), ['f1']);
    sideFoldRow(li);
    assert.equal(li.cls.has('collapsed'), false);
    assert.equal(li.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(JSON.parse(localStorage.getItem(SIDE_FOLDS_KEY)), []);
  });

  test('folding keeps the other folded folders, and an unknown row is ignored', () => {
    const localStorage = storage({ [SIDE_FOLDS_KEY]: JSON.stringify(['keep']) });
    const { sideFoldRow } = side(localStorage, null, () => {});
    const li = row('f2', 'ol-node side-folder');
    li.dataset = { folder: 'f2' };
    sideFoldRow(li);
    assert.deepEqual(JSON.parse(localStorage.getItem(SIDE_FOLDS_KEY)).sort(), ['f2', 'keep']);
    assert.doesNotThrow(() => sideFoldRow(null));
  });

  test('activating a map opens it; activating a folder folds it; the open map is not reopened', () => {
    const opened = [];
    const localStorage = storage();
    const li = row('m1', 'ol-node side-map');
    li.dataset = { map: 'm1' };
    const { sideActivateRow } = side(localStorage, { id: 'other' }, id => opened.push(id));
    sideActivateRow(li);
    assert.deepEqual(opened, ['m1']);

    const again = side(localStorage, { id: 'm1' }, id => opened.push(id));
    again.sideActivateRow(li);
    assert.deepEqual(opened, ['m1'], 'the open map is already open');

    const folder = row('f1', 'ol-node side-folder');
    folder.dataset = { folder: 'f1' };
    const { sideActivateRow: activate2 } = side(localStorage, { id: 'm1' }, id => opened.push(id));
    activate2(folder);
    assert.equal(folder.cls.has('collapsed'), true, 'a folder toggles instead of opening');
    assert.deepEqual(opened, ['m1']);
  });
  // A folded folder's rows stay in the markup (so unfolding has them to show),
  // which means a fold must not leave the keyboard on a row that is hidden.
  describe('the keyboard and a fold', () => {
    const tree = () => {
      const top = group('ol-tree'); top.id = 'mapList';
      const f = top.append(row('f1', 'ol-node side-folder')); f.dataset = { folder: 'f1' };
      f.setAttribute('aria-expanded', 'true');
      const sub = f.append(group('ol-sub'));
      const inner = sub.append(row('m1', 'ol-node side-map')); inner.dataset = { map: 'm1' };
      return { top, f, inner };
    };
    const withDoc = (localStorage, activeElement) => loadFns(
      ['olSetFolded', 'sideFolds', 'sideFoldsSave', 'sideFoldRow', 'sideMarkFocus', 'sideRowShown'],
      { SIDE_FOLDS_KEY, localStorage, document: { activeElement } },
    );

    test('a row inside a folded folder is not shown; folding it back in shows it', () => {
      const { f, inner } = tree();
      const { sideFoldRow, sideRowShown } = withDoc(storage(), null);
      assert.equal(sideRowShown(inner), true);
      sideFoldRow(f, true);
      assert.equal(sideRowShown(inner), false);
      assert.equal(sideRowShown(f), true, 'the folder itself stays');
      sideFoldRow(f, false);
      assert.equal(sideRowShown(inner), true);
    });

    test('folding away the row with the tab stop hands it, and the focus, to the folder', () => {
      const { f, inner } = tree();
      inner.tabIndex = 0;
      const { sideFoldRow } = withDoc(storage(), inner);
      sideFoldRow(f, true);
      assert.equal(inner.tabIndex, -1);
      assert.equal(f.tabIndex, 0);
      assert.equal(f.focused, true, 'the focus was inside, so it moves too');
    });

    test('folding a branch the keyboard is not in leaves the tab stop alone', () => {
      const { top, f, inner } = tree();
      const other = top.append(row('m2', 'ol-node side-map')); other.dataset = { map: 'm2' };
      other.tabIndex = 0;
      const { sideFoldRow } = withDoc(storage(), other);
      sideFoldRow(f, true);
      assert.equal(other.tabIndex, 0);
      assert.equal(f.tabIndex, -1);
      assert.equal(f.focused, false);
      assert.equal(inner.focused, false);
    });
  });
});

// Move is in the markup only when it has a legal target, so wiring it blind threw
// on the missing button and took every later item (Delete, Delete and its maps)
// with it: the menu opened and did nothing. The browser run found this; a source
// check keeps a blind assignment from coming back.
describe('a menu item that is only sometimes rendered', () => {
  for (const fn of ['openFolderMenu', 'openRowMenu']) {
    test(fn + ' wires Move behind a guard', () => {
      const src = extractFunction(fn);
      assert.match(src, /querySelector\('\[data-a="move"\]'\)/, 'Move is still wired somewhere');
      assert.doesNotMatch(src, /querySelector\('\[data-a="move"\]'\)\.onclick/, 'a blind assignment is what broke the menu');
    });
  }
});

describe('the markup a screen reader gets', () => {
  const { sideRowHtml } = loadFns(['sideRowHtml', 'escapeHtml', 'safeColor'], { SAFE_COLOR_RE: loadConst('SAFE_COLOR_RE') });
  const folder = (over = {}) => ({ kind: 'folder', id: 'f1', level: 1, label: 'Work', expanded: true, hasKids: true, children: [], ...over });
  const map = (over = {}) => ({ kind: 'map', id: 'm1', level: 1, label: 'Plan', color: '#e0613a', pinned: false, active: false, children: [], ...over });

  test('a folder is a treeitem with its level and its expanded state', () => {
    const open = sideRowHtml(folder());
    assert.match(open, /role="treeitem"/);
    assert.match(open, /aria-level="1"/);
    assert.match(open, /aria-expanded="true"/);
    assert.match(open, /aria-selected="false"/);
    assert.match(open, /tabindex="-1"/);
    assert.match(sideRowHtml(folder({ expanded: false })), /aria-expanded="false"/);
    assert.match(sideRowHtml(folder({ expanded: false })), /class="ol-node side-folder collapsed"/);
  });

  test('a folder row carries a folder icon, hidden from a screen reader', () => {
    assert.match(sideRowHtml(folder()), /<span class="fold-ic" aria-hidden="true"><\/span><span class="nm">Work</);
    assert.match(sideRowHtml(folder({ hasKids: false })), /class="fold-ic"/, 'an empty folder too: it has no twist to tell it from a map');
    assert.doesNotMatch(sideRowHtml(map()), /fold-ic/);
  });

  test('the icon is the closed folder when folded or empty, the open one otherwise', () => {
    const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
    const rule = sel => { const m = css.match(new RegExp(sel + "[^{]*\\{content:'([^']+)'\\}")); return m && m[1]; };
    assert.equal(rule(String.raw`#mapList \.folder-row \.fold-ic::before`), '\\1F4C2', 'open');
    assert.equal(rule(String.raw`#mapList \.ol-node\.collapsed > \.folder-row \.fold-ic::before,\s*#mapList \.folder-row \.ol-twist\.ol-leaf \+ \.fold-ic::before`), '\\1F4C1', 'closed');
  });

  test('a leaf folder has no aria-expanded, which is what "not expandable" means', () => {
    assert.doesNotMatch(sideRowHtml(folder({ hasKids: false })), /aria-expanded/);
    assert.match(sideRowHtml(folder({ hasKids: false })), /ol-twist ol-leaf/);
  });

  test('the open map is selected, and every row carries the level it was given', () => {
    assert.match(sideRowHtml(map({ active: true })), /aria-selected="true"/);
    assert.match(sideRowHtml(map()), /aria-selected="false"/);
    assert.match(sideRowHtml(map({ level: 3 })), /aria-level="3"/);
    assert.match(sideRowHtml(folder({ level: 2 })), /aria-level="2"/);
  });

  test('children are a group inside the row, so a collapse can hide them', () => {
    const withKid = folder({ children: [map({ level: 2 })] });
    assert.match(sideRowHtml(withKid), /<ul class="ol-sub" role="group"><li class="ol-node side-map"/);
  });

  test('labels, colours and ids are escaped', () => {
    const html = sideRowHtml(map({ label: '<script>x</script>', color: '"><img>' }));
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /&lt;img|<img/, 'a colour that is not a colour is not written at all');
    assert.match(html, /background:#e0613a"/, 'the default dot stands in for it');
    // Escaping keeps a value inside the attribute, not inside the declaration.
    const css = sideRowHtml(map({ color: 'red;background-image:url(https://x.invalid/t)' }));
    assert.doesNotMatch(css, /url\(/, 'a second declaration cannot ride in on the colour');
    assert.match(sideRowHtml(map({ color: '#3a6ea5' })), /background:#3a6ea5"/, 'a real colour still is one');
    assert.match(sideRowHtml(folder({ id: 'a"b' })), /data-folder="a&quot;b"/);
  });
});
