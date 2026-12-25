// Panning and zooming repainted every topic on every frame until the canvas
// became its own layer while it moves, and only then: a layer kept for good
// leaves text soft after a zoom. Layout slides animate what is on screen, and
// step aside when half the map would slide. Frame times and sharpness need a
// browser and were measured there; what is decided, and when, is pinned here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, extractConst, loadFns } from './helpers/load-app-fns.mjs';

describe('the canvas is a layer only while it moves', () => {
  const REST = extractConst('CANVAS_REST_MS');
  function canvas() {
    let now = 1000, timer = null;
    const viewport = { style: { willChange: '' } };
    const mark = new Function('viewport', 'performance', 'setTimeout', 'clearTimeout', 'CANVAS_REST_MS',
      `let _canvasMovedAt = -Infinity, _canvasRestTimer = 0; ${extractFunction('markCanvasMoving')} return markCanvasMoving;`)(
      viewport, { now: () => now }, (fn, ms) => { timer = { fn, at: now + ms }; return 1; }, () => { timer = null; }, REST);
    const pass = ms => { now += ms; if (timer && now >= timer.at) { const t = timer; timer = null; t.fn(); } };
    return { mark, pass, get layer() { return viewport.style.willChange; } };
  }

  test('one jump (a fit, a map being opened) does not make a layer', () => {
    const c = canvas();
    c.mark();
    assert.equal(c.layer, '');
    c.pass(1000); c.mark();
    assert.equal(c.layer, '');
  });
  test('frames in a row do, through slow ones, and it goes once the canvas rests', () => {
    const c = canvas();
    c.mark(); c.pass(16); c.mark();
    assert.equal(c.layer, 'transform');
    for (let i = 0; i < 20; i++) { c.pass(REST - 20); c.mark(); assert.equal(c.layer, 'transform'); }
    c.pass(REST);
    assert.equal(c.layer, '');
  });
  test('it works again for the next gesture', () => {
    const c = canvas();
    c.mark(); c.pass(16); c.mark(); c.pass(REST); c.pass(1000);
    c.mark(); assert.equal(c.layer, '');
    c.pass(16); c.mark(); assert.equal(c.layer, 'transform');
  });
  test('every movement goes through applyView, which marks it', () => {
    assert.match(extractFunction('applyView'), /markCanvasMoving\(\)/);
  });
});

describe('which topics slide into a new layout', () => {
  const { flipMoves } = loadFns(['flipMoves']);
  const area = { x: 0, y: 0, w: 1000, h: 800 };
  const at = (x, y) => ({ x, y, w: 100, h: 40 });

  test('those that moved and can be seen before or after, by how far they came', () => {
    const before = { stays: at(10, 10), moved: at(10, 100), leaves: at(10, 700), enters: at(10, 900), far: at(5000, 10) };
    const nodes = { stays: at(10, 10), moved: at(60, 90), leaves: at(10, 900), enters: at(10, 700), far: at(5000, 90), fresh: at(10, 300) };
    assert.deepEqual(flipMoves(before, nodes, area, 10), [
      { id: 'moved', dx: -50, dy: 10 }, { id: 'leaves', dx: 0, dy: -200 }, { id: 'enters', dx: 0, dy: 200 }]);
  });
  test('a topic partly on screen counts', () => {
    assert.equal(flipMoves({ a: at(-60, 10) }, { a: at(-60, 60) }, area, 10).length, 1);
    assert.equal(flipMoves({ a: at(-160, 10) }, { a: at(-160, 60) }, area, 10).length, 0);
  });
  test('none slide when more than the limit would; ones off screen do not count towards it', () => {
    const before = {}, nodes = {};
    for (let i = 0; i < 10; i++) { before['n' + i] = at(10, i); nodes['n' + i] = at(20, i); }
    for (let i = 0; i < 50; i++) { before['f' + i] = at(9000, i); nodes['f' + i] = at(9100, i); }
    assert.equal(flipMoves(before, nodes, area, 10).length, 10);
    assert.deepEqual(flipMoves(before, nodes, area, 9), []);
  });
});
