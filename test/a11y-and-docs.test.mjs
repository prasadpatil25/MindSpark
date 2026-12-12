// Two missing must-haves:
//  - the canvas was a heap of absolutely positioned boxes to a screen reader,
//    and the outline dock could not be used from the keyboard at all;
//  - CI and code comments cite AGENTS.md rules that did not exist, and there
//    was no SECURITY.md saying how to report a problem privately.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { loadFns, extractFunction } from './helpers/load-app-fns.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const APP = read('public/app.js');

function fakeEl() {
  const attrs = {};
  return { attrs, setAttribute: (k, v) => { attrs[k] = String(v); }, removeAttribute: k => { delete attrs[k]; } };
}

describe('canvas nodes are a tree to assistive technology', () => {
  const { nodeAria } = loadFns(['nodeAria'], { sel: 'b' });
  test('a node is a treeitem with its level, selection and fold state', () => {
    const a = fakeEl(); nodeAria(a, 'a', { collapsed: true }, true, 1);
    assert.deepEqual(a.attrs, { role: 'treeitem', 'aria-level': '2', 'aria-selected': 'false', 'aria-expanded': 'false' });
    const b = fakeEl(); nodeAria(b, 'b', {}, false, 0);
    assert.deepEqual(b.attrs, { role: 'treeitem', 'aria-level': '1', 'aria-selected': 'true' }, 'a leaf has no aria-expanded');
  });
  test('the viewport is the tree, and the edge drawing is hidden from it', () => {
    const html = read('public/index.html');
    assert.match(html, /<div id="viewport" role="tree" aria-label="Mind map">/);
    assert.match(html, /<svg id="edges" aria-hidden="true">/);
  });
  test('both the new-element and the reused-element paths of render() set the attributes', () => {
    const r = extractFunction('render');
    assert.match(r, /nodeAria\(el, id, n, hasKids, zd\[id\]\)/);
    assert.match(r, /_old\.setAttribute\('aria-selected'/);
  });
});

describe('a change of selection is read out', () => {
  const map = { rootId: 'r', nodes: {
    r: { id: 'r', text: 'Plan', parent: null },
    a: { id: 'a', text: '<b>Budget</b>', parent: 'r', collapsed: true },
    x: { id: 'x', text: 'Rent', parent: 'a' }, y: { id: 'y', text: 'Food', parent: 'a' },
  } };
  const { selectionAnnouncement } = loadFns(['selectionAnnouncement'], {
    map, childrenOf: id => Object.values(map.nodes).filter(n => n.parent === id).map(n => n.id),
    nodeTextPlain: t => t.replace(/<[^>]+>/g, ''),
  });
  test('names the node, its level and its children', () => {
    assert.equal(selectionAnnouncement('a'), 'Budget, level 2, 2 children, collapsed');
    assert.equal(selectionAnnouncement('r'), 'Plan, level 1, 1 child');
    assert.equal(selectionAnnouncement('x'), 'Rent, level 3');
    assert.equal(selectionAnnouncement('nope'), '');
  });
  test('select() announces only when the selection actually changes', () => {
    const s = extractFunction('select');
    assert.match(s, /const changed = sel!==id;/);
    assert.match(s, /if\(changed\) announceSelection\(id\);/);
  });
});

describe('the outline dock is a keyboard tree', () => {
  test('rows are treeitems with roving tabindex inside role=tree / role=group', () => {
    const r = extractFunction('renderOutline');
    assert.match(r, /role="tree" aria-label="Outline"/);
    assert.match(r, /class="ol-sub" role="group"/);
    assert.match(r, /role="treeitem" aria-selected=/);
    assert.match(r, /tabindex="\$\{focusable\?0:-1\}"/);
  });
  test('the arrow keys, Home, End, Enter and Space are handled', () => {
    // The keys live in the shared handler, so both trees get them; each supplies
    // what a row means.
    const k = extractFunction('treeKeydown');
    for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter', "' '"])
      assert.ok(k.includes(key), key);
    assert.match(APP, /pane\.addEventListener\('keydown', olKeydown\)/);
  });
});

describe('the sidebar map list is a keyboard tree', () => {
  test('the list is a role=tree of treeitems with their level and fold state', () => {
    const r = extractFunction('sideRowHtml');
    assert.match(r, /role="treeitem"/);
    assert.match(r, /aria-level="'\+n\.level/);
    assert.match(r, /aria-expanded=/);
    assert.match(r, /aria-selected=/);
    assert.match(APP, /<ul class="ol-tree side-tree" role="tree" aria-label="Your maps">/);
    assert.match(APP, /<ul class="ol-sub" role="group">/);
  });
  test('it uses the same handler as the outline dock, on the list element', () => {
    assert.match(APP, /list\.addEventListener\('keydown', sideKeydown\)/);
    const k = extractFunction('sideKeydown');
    assert.match(k, /treeKeydown\(e, e\.currentTarget, \{/);
    assert.match(k, /activate:/);
  });
  test('only one row is in the tab order, and folding keeps the tree focusable', () => {
    assert.match(APP, /tabindex="-1">/);
    const d = extractFunction('drawSideTree');
    assert.match(d, /stop\.tabIndex=0/);
    assert.match(d, /rows\.forEach\(r=>\{ r\.tabIndex=-1; \}\)/);
  });
  test('folding keeps aria-expanded in step', () => {
    const { olSetFolded } = loadFns(['olSetFolded'], {});
    const classes = new Set();
    const li = { ...fakeEl(), hasAttribute: k => k === 'aria-expanded', classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
    olSetFolded(li, true);
    assert.equal(li.attrs['aria-expanded'], 'false');
    assert.ok(classes.has('collapsed'));
    olSetFolded(li, false);
    assert.equal(li.attrs['aria-expanded'], 'true');
  });
});

describe('AGENTS.md and SECURITY.md exist and say what the code cites', () => {
  test('every "AGENTS.md rule N" cited in the repo is a rule in AGENTS.md', () => {
    const agents = read('AGENTS.md');
    const cited = new Set();
    for (const f of ['public/app.js', '.github/workflows/ci.yml', 'public/index.html'])
      for (const m of read(f).matchAll(/AGENTS\.md rule (\d+)/g)) cited.add(m[1]);
    assert.ok(cited.size >= 2);
    for (const n of cited) assert.match(agents, new RegExp('^### ' + n + '\\. ', 'm'), 'rule ' + n);
  });
  test('the sections the code points to are there', () => {
    const agents = read('AGENTS.md');
    assert.match(agents, /^## External hosts need a CSP entry$/m);
    assert.match(agents, /^## Data tables$/m);
  });
  test('SECURITY.md says how to report privately', () => {
    assert.ok(existsSync(new URL('../SECURITY.md', import.meta.url)));
    assert.match(read('SECURITY.md'), /security\/advisories\/new/);
  });
});
