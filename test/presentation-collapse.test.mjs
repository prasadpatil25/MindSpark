// A presentation walks every branch, closed ones included. It used to open them on
// the map itself until it ended, so autosave stored the map expanded, and closing
// the tab mid-presentation lost which branches were closed. Now they are open only
// while something is being drawn.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction } from './helpers/load-app-fns.mjs';

function app() {
  const nodes = {
    r: { id: 'r', parent: null }, a: { id: 'a', parent: 'r', collapsed: true }, b: { id: 'b', parent: 'a', collapsed: true },
    c: { id: 'c', parent: 'b' }, d: { id: 'd', parent: 'r' },
  };
  return new Function('nodes', `
    let map = { id: 'm', rootId: 'r', nodes }, _pres = null, _branchesOpen = false, _ci = null;
    const presKey = () => {}, document = { removeEventListener() {}, querySelectorAll: () => [], body: { classList: { remove() {} } } };
    ${['buildChildIndex', 'hiddenSet', 'presentingMap', 'withBranchesOpen', 'closePresentation'].map(extractFunction).join('\n')}
    return { hiddenSet, presentingMap, withBranchesOpen, get map() { return map; }, set map(v) { map = v; },
             present() { _pres = { order: [], idx: 0, mapId: map.id }; }, get pres() { return _pres; } };`)(nodes);
}

describe('presenting never changes the map', () => {
  test('branches are open while drawing, and exactly as they were afterwards', () => {
    const h = app(), before = JSON.stringify(h.map);
    const during = h.withBranchesOpen(() => h.withBranchesOpen(() => Object.values(h.map.nodes).filter(n => n.collapsed).length));
    assert.equal(during, 0);
    assert.equal(JSON.stringify(h.map), before, 'nested or not, what a save would write is unchanged');
  });
  test('also when drawing throws', () => {
    const h = app(), before = JSON.stringify(h.map);
    assert.throws(() => h.withBranchesOpen(() => { throw new Error('x'); }), /x/);
    assert.equal(JSON.stringify(h.map), before);
    assert.equal(h.withBranchesOpen(() => h.map.nodes.a.collapsed), false, 'and it works again');
  });
  test('every topic counts as visible during a presentation, only then', () => {
    const h = app();
    assert.deepEqual([...h.hiddenSet()], ['b', 'c']);
    h.present();
    assert.deepEqual([...h.hiddenSet()], []);
  });
  test('opening another map ends it, so that map is not drawn expanded', () => {
    const h = app();
    h.present();
    assert.equal(h.presentingMap(), true);
    h.map = { id: 'other', rootId: 'x', nodes: { x: { id: 'x', parent: null } } };
    assert.equal(h.presentingMap(), false);
    assert.equal(h.pres, null);
  });
  test('drawing and layout both go through it, and a layout made to present is not saved', () => {
    assert.match(extractFunction('render'), /presentingMap\(\)\) return withBranchesOpen\(render\)/);
    assert.match(extractFunction('autoLayout'), /presentingMap\(\)\) return withBranchesOpen\(/);
    assert.match(extractFunction('autoLayout'), /if\(!_branchesOpen\) scheduleSave\(\)/);
    assert.doesNotMatch(extractFunction('startPresentation'), /\.collapsed/);
  });
});
