// The shared frame loop behind the animated looks (CANVAS_FX). Two costs it
// used to pay for nothing: the Studio hatch redrew ~270 full-height lines at
// the display's refresh rate for motion under a pixel a frame (#89), and with
// reduced motion on, where the layer is hidden, the loop still woke every
// frame to do nothing (#91).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { extractFunction } from './helpers/load-app-fns.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function loop({ reduced = false, fps, observer, onDisconnect } = {}) {
  const frames = [];
  let draws = 0;
  const query = { matches: reduced };
  const canvas = { width: 0, height: 0, style: {}, getContext: () => ({ setTransform() {} }) };
  const context = vm.createContext({
    requestAnimationFrame: f => { frames.push(f); return frames.length; },
    cancelAnimationFrame: () => { frames.length = 0; },
    window: { matchMedia: () => query, addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1,
      IntersectionObserver: observer && class { constructor(cb) { observer(cb); } observe() {} disconnect() { if (onDisconnect) onDisconnect(); } } },
    IntersectionObserver: observer && class { constructor(cb) { observer(cb); } observe() {} disconnect() { if (onDisconnect) onDisconnect(); } },
    document: { documentElement: {}, createElement: () => canvas },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} },
    stage: { clientWidth: 800, clientHeight: 600 },
    performance: { now: () => 0 },
    lookStill: () => query.matches,
    _fxEl: { querySelector: () => canvas, appendChild() {} },
  });
  vm.runInContext(`
    let _fxCanvas=null, _fxCtx=null, _fxRaf=null, _fxW=0, _fxH=0;
    let _fxPausedUntil=0, _fxResizeTimer=null, _fxResizeObs=null;
    let _fxDraw=null, _fxOnAlloc=null, _fxOnStop=null, _fxColorVar='', _fxColor='';
    let _fxLast=0, _fxMinGap=0, _fxVisible=true, _fxSeen=null;
    const FX_CAP_SLACK_MS=4;
    function _fxResize(){}
    ${['_fxFrame', '_startFxCanvas', '_stopFxCanvas', '_fxReducedChanged', '_fxShouldRun', '_fxIntersect', '_fxUpdateColor', '_fxApplySize', '_fxDrawStill'].map(extractFunction).join('\n')}
  `, context);
  const spec = { canvasClass: 'c', draw: (ctx, w, h, dt) => { draws++; context.dts.push(dt); }, fps };
  context.dts = [];
  context._startFxCanvas(spec);
  // Run the queued frame at time `now`.
  const frame = now => { const f = frames.shift(); if (f) f(now); return !!f; };
  return { context, frames, frame, query, get draws() { return draws; } };
}

describe('the animated-look frame loop', () => {
  test('every canvas look is capped, each at the lowest rate that still flows', () => {
    // The registry names draw functions, so read the rows rather than evaluate it.
    const src = APP.slice(APP.indexOf('const CANVAS_FX = {'), APP.indexOf('\n};', APP.indexOf('const CANVAS_FX = {')));
    const row = k => src.slice(src.indexOf("'" + k + "'"), src.indexOf('}', src.indexOf("'" + k + "'")));
    const fps = Number((row('studio-layer').match(/fps:(\d+)/) || [])[1]);
    assert.ok(fps > 0 && fps <= 20, String(fps));
    // A cabin crosses the stage in 22 s; capped below 60 it would visibly step.
    // At 60 the cap only spares a 120 or 144 Hz display.
    assert.equal(Number((row('mountain-layer').match(/fps:(\d+)/) || [])[1]), 60);
    // The rain had no cap: the dearest look to draw, and twice as dear at 120 Hz.
    assert.equal(Number((row('matrix-rain').match(/fps:(\d+)/) || [])[1]), 30);
  });

  test('a capped look draws at its rate, and its motion keeps real time', () => {
    const l = loop({ fps: 15 });
    for (let t = 0; t <= 1000; t += 1000 / 60) l.frame(t);   // one second of 60 Hz frames
    assert.ok(l.draws >= 14 && l.draws <= 16, 'about 15 draws, not 60: ' + l.draws);
    const time = l.context.dts.reduce((a, b) => a + b, 0);
    assert.ok(time > 900, 'the drawn time still adds up to the second that passed: ' + time);
  });

  // Real frames are not exactly a display frame apart. Without slack, one that
  // arrived a hair early was skipped, and a 15 fps cap drew 13 a second.
  test('a cap holds its rate when frames arrive a little early or late', () => {
    const l = loop({ fps: 15 });
    let t = 0;
    for (let i = 0; t <= 1000; i++) { l.frame(t); t += 1000 / 60 + (i % 2 ? -1.5 : 1.5); }
    assert.ok(l.draws >= 15, 'at least 15 draws: ' + l.draws);
  });

  test('a 60 fps cap draws every frame at 60 Hz and every other one at 120 Hz', () => {
    for (const [hz, min, max] of [[60, 59, 61], [120, 59, 61]]) {
      const l = loop({ fps: 60 });
      for (let t = 0; t <= 1000; t += 1000 / hz) l.frame(t);
      assert.ok(l.draws >= min && l.draws <= max, hz + ' Hz drew ' + l.draws);
    }
  });

  test('the loop stops while the layer is out of view, and starts when it is back', () => {
    let seen;
    const l = loop({ observer: cb => { seen = cb; } });
    l.frame(16);
    assert.equal(l.draws, 1);
    seen([{ isIntersecting: false }]);
    assert.equal(l.frames.length, 0, 'no frame left queued');
    seen([{ isIntersecting: true }]);
    assert.equal(l.frames.length, 1);
    l.frame(32);
    assert.equal(l.draws, 2);
  });

  test('stopping the look disconnects the visibility observer', () => {
    let gone = false;
    const l = loop({ observer: () => {}, onDisconnect: () => { gone = true; } });
    l.context._stopFxCanvas();
    assert.ok(gone);
  });

  test('a 30 fps cap draws 30 a second whatever the display runs at', () => {
    for (const hz of [60, 120, 144]) {
      const l = loop({ fps: 30 });
      for (let t = 0; t <= 1000; t += 1000 / hz) l.frame(t);
      assert.ok(l.draws >= 28 && l.draws <= 32, hz + ' Hz drew ' + l.draws);
    }
  });

  test('an uncapped look draws every frame', () => {
    const l = loop();
    for (let t = 0; t <= 1000; t += 1000 / 60) l.frame(t);
    assert.ok(l.draws >= 59, String(l.draws));
  });

  // applyLookMotion() calls _fxReducedChanged when the device setting or the
  // theme panel switch changes; here the query stands in for lookStill().
  test('with look animations still the loop never starts, and starts when they are back', () => {
    const l = loop({ reduced: true });
    assert.equal(l.frames.length, 0, 'no frame requested');
    l.query.matches = false;
    l.context._fxReducedChanged();
    assert.equal(l.frames.length, 1);
    l.frame(16);
    assert.equal(l.draws, 2, 'the still frame, then the first moving one');
  });

  test('a look that starts still draws one frame and keeps it, also after a resize', () => {
    const l = loop({ reduced: true });
    assert.equal(l.draws, 1, 'one frame, so the scenery shows');
    assert.deepEqual(l.context.dts, [0], 'drawn without moving');
    assert.equal(l.frames.length, 0, 'and no loop');
    l.context.stage.clientWidth = 900;
    l.context._fxApplySize();
    assert.equal(l.draws, 2, 'a resize clears the canvas, so it is drawn again');
    l.context._fxApplySize();
    assert.equal(l.draws, 2, 'but not when nothing changed');
  });

  test('stilling look animations while it runs stops the loop', () => {
    const l = loop();
    l.frame(16);
    l.query.matches = true;
    l.context._fxReducedChanged();
    assert.equal(l.frames.length, 0);
    assert.equal(l.frame(32), false, 'nothing left to run');
  });
});

// The rain draws about 2,000 glyphs a frame. It used to change alpha, fill
// and shadow before every one, and drew the rows that had faded to nothing.
describe('the Matrix rain', () => {
  test('draws each visible glyph once, and changes shadow only for the glowing ones', async () => {
    const { loadFns, extractConst } = await import('./helpers/load-app-fns.mjs');
    const { _drawMatrixRain } = loadFns(['_drawMatrixRain', '_allocMatrixCols'], {
      _MATRIX_CHARS: extractConst('_MATRIX_CHARS'), _matrixShine: [], _matrixCols: null, _fxColor: '#0f0',
    });
    let texts = 0, blurSets = 0, faded = 0, blurOnTrail = 0;
    const ctx = { globalAlpha: 1, clearRect() {} };
    let blur = 0, fill = '';
    Object.defineProperty(ctx, 'shadowBlur', { get: () => blur, set: v => { blur = v; blurSets++; } });
    Object.defineProperty(ctx, 'fillStyle', { get: () => fill, set: v => { fill = v; } });
    ctx.fillText = () => {
      texts++;
      if (ctx.globalAlpha <= 0) faded++;
      if (fill === '#0f0' && blur) blurOnTrail++;
    };
    for (let f = 0; f < 120; f++) _drawMatrixRain(ctx, 1600, 900, 16);
    assert.ok(texts > 120 * 200, 'the rain is drawn: ' + texts);
    assert.equal(faded, 0, 'no glyph is drawn fully transparent');
    assert.equal(blurOnTrail, 0, 'the trail is drawn without a shadow');
    assert.ok(blurSets <= 120 * 4, 'a few shadow changes a frame, not one per glyph: ' + blurSets);
    assert.equal(ctx.globalAlpha, 1);
    assert.equal(blur, 0);
  });
});
