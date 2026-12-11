// The "in the Studio" look's cross-hatch used to be a static CSS pattern on
// the stage. It now sways slowly on the shared look canvas (CANVAS_FX), each
// line around its own base position, and falls back to the static pattern
// under prefers-reduced-motion.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadFns } from './helpers/load-app-fns.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const APP = read('public/app.js'), CSS = read('public/styles.css');

function fakeCtx() {
  const lines = [];
  let cur = null;
  return {
    lines, alphas: [],
    clearRect() {}, beginPath() {}, stroke() {},
    moveTo(x, y) { cur = { x0: x, y0: y }; },
    lineTo(x, y) { lines.push({ ...cur, x1: x, y1: y }); },
    set globalAlpha(a) { this.alphas.push(a); }, get globalAlpha() { return this.alphas.at(-1); },
  };
}

describe('the studio hatch sways on the shared look canvas', () => {
  const { _studioHash, _studioLineX } = loadFns(['_studioHash', '_studioLineX'], {});

  test('the hash is deterministic and in [0, 1)', () => {
    for (let n = -50; n < 200; n++) {
      const v = _studioHash(n);
      assert.equal(v, _studioHash(n));
      assert.ok(v >= 0 && v < 1, String(v));
    }
  });

  test('a line stays within half a tile of its base, so neighbours never swap order', () => {
    const tile = 31;
    for (let d = -310; d <= 310; d += tile)
      for (const t of [0, 1e3, 5e4, 3e5, 9e6])
        for (const salt of [0, 3])
          assert.ok(Math.abs(_studioLineX(t, d, tile, salt) - d) < tile / 2);
  });

  test('the two slopes move independently', () => {
    let differs = 0;
    for (let d = 0; d < 310; d += 31) if (_studioLineX(12345, d, 31, 0) !== _studioLineX(12345, d, 31, 3)) differs++;
    assert.ok(differs >= 9);
  });

  test('it draws both families across the whole stage, fainter than the static 12%', () => {
    const { _drawStudio } = loadFns(['_studioHash', '_studioLineX', '_drawStudio'], { _fxColor: '#333' });
    _drawStudio.t = 0;
    const ctx = fakeCtx();
    _drawStudio(ctx, 600, 400, 16);
    const down = ctx.lines.filter(l => l.x1 > l.x0), up = ctx.lines.filter(l => l.x1 < l.x0);
    assert.ok(down.length > 30 && up.length > 30);
    assert.ok(Math.min(...down.map(l => l.x0)) < -400 && Math.max(...up.map(l => l.x0)) > 1000, 'covers the corners');
    assert.ok(ctx.alphas[0] > 0 && ctx.alphas[0] <= 0.1);
    assert.equal(ctx.alphas.at(-1), 1, 'alpha is restored for the next look');
  });

  test('wired like the other animated looks', () => {
    assert.match(APP, /studio:\['studio-layer'\]/);
    assert.match(APP, /'studio-layer': \{ canvasClass:'studio-layer-canvas', colorVar:'--ink', draw:_drawStudio, fps:\d+ \}/);
    assert.match(CSS, /:root\[data-look="studio"\] \.studio-layer\{display:block;\}/);
  });

  test('reduced motion hides the canvas, leaving the static hatch', () => {
    const rm = [...CSS.matchAll(/@media \(prefers-reduced-motion: reduce\)\{([\s\S]*?)\n\}/g)].map(m => m[1]).join('\n');
    assert.match(rm, /\.studio-layer\{ display:none !important; \}/);
    assert.match(CSS, /:root\[data-look="studio"\] \.stage\{\s*background-image:\s*repeating-linear-gradient\(45deg/);
  });
});
