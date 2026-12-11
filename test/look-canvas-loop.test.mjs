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

function loop({ reduced = false, fps } = {}) {
  const frames = [];
  let draws = 0, listeners = new Set();
  const query = { matches: reduced, addEventListener: (k, f) => listeners.add(f), removeEventListener: (k, f) => listeners.delete(f) };
  const canvas = { width: 0, height: 0, style: {}, getContext: () => ({ setTransform() {} }) };
  const context = vm.createContext({
    requestAnimationFrame: f => { frames.push(f); return frames.length; },
    cancelAnimationFrame: () => { frames.length = 0; },
    window: { matchMedia: () => query, addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1 },
    document: { documentElement: {}, createElement: () => canvas },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} },
    stage: { clientWidth: 800, clientHeight: 600 },
    performance: { now: () => 0 },
    _fxEl: { querySelector: () => canvas, appendChild() {} },
  });
  vm.runInContext(`
    let _fxCanvas=null, _fxCtx=null, _fxRaf=null, _fxW=0, _fxH=0;
    let _fxPausedUntil=0, _fxResizeTimer=null, _fxResizeObs=null;
    let _fxDraw=null, _fxOnAlloc=null, _fxOnStop=null, _fxColorVar='', _fxColor='';
    let _fxReducedQ=null, _fxLast=0, _fxMinGap=0;
    function _fxResize(){}
    ${['_fxFrame', '_startFxCanvas', '_stopFxCanvas', '_fxReducedChanged', '_fxUpdateColor', '_fxApplySize'].map(extractFunction).join('\n')}
  `, context);
  const spec = { canvasClass: 'c', draw: (ctx, w, h, dt) => { draws++; context.dts.push(dt); }, fps };
  context.dts = [];
  context._startFxCanvas(spec);
  // Run the queued frame at time `now`.
  const frame = now => { const f = frames.shift(); if (f) f(now); return !!f; };
  return { context, frames, frame, query, listeners, get draws() { return draws; } };
}

describe('the animated-look frame loop', () => {
  test('the Studio look is capped, and the gondolas and the rain are not', () => {
    // The registry names draw functions, so read the rows rather than evaluate it.
    const src = APP.slice(APP.indexOf('const CANVAS_FX = {'), APP.indexOf('\n};', APP.indexOf('const CANVAS_FX = {')));
    const row = k => src.slice(src.indexOf("'" + k + "'"), src.indexOf('}', src.indexOf("'" + k + "'")));
    const fps = Number((row('studio-layer').match(/fps:(\d+)/) || [])[1]);
    assert.ok(fps > 0 && fps <= 20, String(fps));
    assert.doesNotMatch(row('mountain-layer'), /fps:/, 'a cabin crosses the stage in 22 s; capped, it would visibly step');
    assert.doesNotMatch(row('matrix-rain'), /fps:/);
  });

  test('a capped look draws at its rate, and its motion keeps real time', () => {
    const l = loop({ fps: 15 });
    for (let t = 0; t <= 1000; t += 1000 / 60) l.frame(t);   // one second of 60 Hz frames
    assert.ok(l.draws >= 14 && l.draws <= 16, 'about 15 draws, not 60: ' + l.draws);
    const time = l.context.dts.reduce((a, b) => a + b, 0);
    assert.ok(time > 900, 'the drawn time still adds up to the second that passed: ' + time);
  });

  test('an uncapped look draws every frame', () => {
    const l = loop();
    for (let t = 0; t <= 1000; t += 1000 / 60) l.frame(t);
    assert.ok(l.draws >= 59, String(l.draws));
  });

  test('with reduced motion the loop never starts, and starts when the setting is turned off', () => {
    const l = loop({ reduced: true });
    assert.equal(l.frames.length, 0, 'no frame requested');
    l.query.matches = false;
    for (const f of l.listeners) f();
    assert.equal(l.frames.length, 1);
    l.frame(16);
    assert.equal(l.draws, 1);
  });

  test('turning reduced motion on while it runs stops the loop', () => {
    const l = loop();
    l.frame(16);
    l.query.matches = true;
    for (const f of l.listeners) f();
    assert.equal(l.frames.length, 0);
    assert.equal(l.frame(32), false, 'nothing left to run');
  });

  test('stopping the look removes its reduced-motion listener', () => {
    const l = loop();
    assert.equal(l.listeners.size, 1);
    l.context._stopFxCanvas();
    assert.equal(l.listeners.size, 0);
  });
});
