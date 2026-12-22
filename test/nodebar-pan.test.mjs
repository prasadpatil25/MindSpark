// Panning or zooming with a topic selected keeps its toolbar on screen. It
// used to measure the toolbar on every step, which forces the browser to
// finish all pending style and layout work at once. The toolbar keeps its
// size at every zoom, so one measurement is enough until the bar changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns } from './helpers/load-app-fns.mjs';

// A toolbar laid out the way the browser does it: left/top in map space, top
// centre on that point, a fixed on-screen size, the whole page at zoom z.
function world({ z = 1, W = 320, H = 40 } = {}) {
  const view = { x: 0, y: 0, k: 1 };
  const stageRect = { left: 200, top: 50, right: 200 + 1200 * z, bottom: 50 + 700 * z, width: 1200 * z, height: 700 * z };
  let reads = 0;
  const bar = {
    style: {},
    getBoundingClientRect() {
      reads++;
      const l = parseFloat(this.style.left), t = parseFloat(this.style.top);
      const cx = stageRect.left + (view.x + l * view.k) * z, top = stageRect.top + (view.y + t * view.k) * z;
      return { left: cx - W * z / 2, right: cx + W * z / 2, top, bottom: top + H * z, width: W * z, height: H * z };
    },
  };
  // The remembered box is a top-level let in app.js; a parameter stands in for it.
  const deps = { view, stage: {}, _prevStageRect: stageRect, _uiZ: () => z, _nodeBarBox: null };
  const fns = loadFns(['nodeBarBasePosition', 'positionAndClampNodeBar'], deps);
  return { ...fns, view, bar, stageRect, get reads() { return reads; } };
}

const node = { x: 300, y: 200, w: 120, h: 40 };

test('one measurement for a whole pan and zoom, with the same result as measuring every time', () => {
  for (const z of [1, 1.25]) {
    const a = world({ z }), b = world({ z });
    const steps = [];
    for (let i = 0; i < 80; i++) steps.push({ x: -900 + i * 27, y: 400 - i * 13, k: 0.4 + (i % 9) * 0.2 });
    for (const s of steps) {
      Object.assign(a.view, s); Object.assign(b.view, s);
      a.positionAndClampNodeBar(a.bar, node);
      b.positionAndClampNodeBar(b.bar, { ...node });   // a new object every time: never reuses
      assert.ok(Math.abs(parseFloat(a.bar.style.left) - parseFloat(b.bar.style.left)) < 1e-6, JSON.stringify(s));
      assert.ok(Math.abs(parseFloat(a.bar.style.top) - parseFloat(b.bar.style.top)) < 1e-6, JSON.stringify(s));
    }
    assert.equal(a.reads, 1, 'measured once');
    assert.equal(b.reads, steps.length);
  }
});

test('the bar is clamped inside the stage, at the edges too', () => {
  const a = world();
  Object.assign(a.view, { x: -260, y: 0, k: 1 });   // node near the left edge
  a.positionAndClampNodeBar(a.bar, node);
  Object.assign(a.view, { x: 1000, y: 520, k: 1 }); // and near the bottom right
  a.positionAndClampNodeBar(a.bar, node);
  const r = a.bar.getBoundingClientRect();
  assert.ok(r.right <= a.stageRect.right - 8 + 1e-6 && r.bottom <= a.stageRect.bottom - 8 + 1e-6, JSON.stringify(r));
});

test('a new bar, another node or a hidden bar is measured again', () => {
  const a = world();
  a.positionAndClampNodeBar(a.bar, node);
  a.positionAndClampNodeBar(a.bar, { ...node });
  assert.equal(a.reads, 2, 'another node');
  const other = Object.create(a.bar); other.style = {};
  a.positionAndClampNodeBar(other, node);
  assert.equal(a.reads, 3, 'a rebuilt bar');
  const hidden = { style: {}, getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }) };
  let n = 0; const h = { style: {}, getBoundingClientRect: () => { n++; return hidden.getBoundingClientRect(); } };
  a.positionAndClampNodeBar(h, node);
  a.positionAndClampNodeBar(h, node);
  assert.equal(n, 2, 'a bar with no box is never remembered');
});
