// The research-scholar page-position ruler is ported from the website's
// right-edge ruler. Its geometry and motion maths live as pure helpers in
// public/app.js and are loaded here from the shipped source (see
// helpers/load-app-fns.mjs), so a rename or drift fails loudly. The DOM
// wiring is checked from source, plus the look registry must keep mounting
// only page-layer (the ruler lives outside LOOK_FX).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractConst, extractFunction, loadFns } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const CSS = readFileSync(join(ROOT, 'public', 'styles.css'), 'utf8');
const RULER = extractConst('SCHOLAR_RULER');
const MEDIA = extractConst('SCHOLAR_RULER_MEDIA');

const {
  clamp01, rulerMap, rulerDocFraction, rulerFractionToWorldY,
  rulerViewYForWorldCentre, rulerYToFraction, rulerTickY,
  rulerSmoothVelocity, rulerTickStretch, rulerTickStyle,
  rulerNeedleOpacity, rulerReadoutAbove, rulerPercent, rulerDigits,
  rulerBracketRect, rulerJumpMs, rulerEaseOutExpo, rulerModeFor,
  rulerGeometry, rulerMapFits, rulerSpread, rulerAtRest,
} = loadFns([
  'clamp01', 'rulerMap', 'rulerDocFraction', 'rulerFractionToWorldY',
  'rulerViewYForWorldCentre', 'rulerYToFraction', 'rulerTickY',
  'rulerSmoothVelocity', 'rulerTickStretch', 'rulerTickStyle',
  'rulerNeedleOpacity', 'rulerReadoutAbove', 'rulerPercent', 'rulerDigits',
  'rulerBracketRect', 'rulerJumpMs', 'rulerEaseOutExpo', 'rulerModeFor',
  'rulerGeometry', 'rulerMapFits', 'rulerSpread', 'rulerAtRest',
]);

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

describe('research-scholar ruler pure helpers', () => {
  test('website tunable defaults are kept', () => {
    assert.equal(RULER.railW, 60);
    assert.equal(RULER.edgePad, 12);
    assert.equal(RULER.minorPct, 1);
    assert.equal(RULER.labelPct, 5);
    assert.equal(RULER.minorAlpha, 0.4);
    assert.equal(RULER.majorAlpha, 0.8);
    assert.equal(RULER.labelAlpha, 0.5);
    assert.equal(RULER.minorLen, 10);
    assert.equal(RULER.majorLen, 20);
    assert.equal(RULER.velRadius, 180);
    assert.equal(RULER.velMax, 0.6);
    assert.equal(RULER.needleFadePct, 3);
    assert.equal(RULER.bracketAlpha, 0.1);
    assert.equal(RULER.ghostAlpha, 1);
    assert.equal(RULER.ghostThick, 3);
    assert.equal(RULER.zoomLerp, 10);
    assert.equal(RULER.zoomInDelay, 150);
    assert.equal(RULER.zoomOutDelay, 150);
    assert.equal(RULER.dragLerp, 0.18);
    assert.equal(RULER.jumpDur, 1.25);
    assert.equal(RULER.introDur, 1);
    assert.equal(RULER.introStagger, 0.01);
    assert.equal(MEDIA, '(pointer: fine) and (hover: hover) and (min-width: 1024px)');
  });

  test('rulerMap uses the website base, span and drift', () => {
    const m = rulerMap(900, 12);
    assert.equal(m.base, 60);
    assert.equal(m.span, 900 - 48 - 24);
    assert.equal(m.drift(0), 60);
    assert.equal(m.drift(1), 60 - 72);
    assert.equal(m.drift(0.25), 60 - 18);
    assert.equal(rulerMap(10, 12).span, 1, 'very short stages keep a usable span');
  });

  test('the viewport-centre fraction maps to and from world bounds', () => {
    assert.equal(rulerDocFraction(0, 0, 1000), 0);
    assert.equal(rulerDocFraction(500, 0, 1000), 0.5);
    assert.equal(rulerDocFraction(1000, 0, 1000), 1);
    assert.equal(rulerDocFraction(-500, 0, 1000), 0, 'clamped above the top');
    assert.equal(rulerDocFraction(2000, 0, 1000), 1, 'clamped below the bottom');
    for (const f of [0, 0.2, 0.5, 0.75, 1]) {
      const y = rulerFractionToWorldY(f, -250, 1750);
      assert.ok(near(rulerDocFraction(y, -250, 1750), f));
    }
    assert.equal(rulerFractionToWorldY(-1, 0, 1000), 0);
    assert.equal(rulerFractionToWorldY(2, 0, 1000), 1000);
    assert.equal(rulerViewYForWorldCentre(250, 800, 2), 400 - 500);
    assert.equal(rulerViewYForWorldCentre(250, 800, 0), 400 - 250, 'bad zoom falls back to 1');
  });

  test('ruler geometry keeps the current tick under the needle at every pan and zoom', () => {
    const stageH = 800;
    const edgePad = RULER.edgePad;
    const minY = -200, maxY = 1800;
    const fitY = rulerViewYForWorldCentre((minY + maxY) / 2, stageH, 1);
    const fit = rulerGeometry(fitY, 1, stageH, minY, maxY, edgePad);
    assert.ok(near(fit.f, 0.5), 'centred bounds put the fit view at 50%');
    assert.ok(near(fit.geom.base + fit.f * fit.geom.span, fit.needleY));
    assert.ok(near(rulerTickY(fit.f * fit.docH, fit.trackY), fit.needleY));

    const states = [];
    for (const k of [0.5, 1, 2.5]) {
      for (const viewY of [fitY - 300, fitY, fitY + 260]) {
        const g = rulerGeometry(viewY, k, stageH, minY, maxY, edgePad);
        states.push(g);
        assert.ok(g.f >= 0 && g.f <= 1);
        assert.ok(near(rulerTickY(g.f * g.docH, g.trackY), g.needleY, 1e-7),
          'the tick at the current fraction lands exactly on the needle');
        assert.ok(near(g.needleY, g.geom.base + g.f * g.geom.span, 1e-7));
        assert.ok(near(g.docH, (maxY - minY) * k));
      }
    }

    const pannedDown = rulerGeometry(fitY + 120, 1, stageH, minY, maxY, edgePad);
    const pannedUp = rulerGeometry(fitY - 120, 1, stageH, minY, maxY, edgePad);
    assert.ok(pannedDown.f < fit.f, 'panning the map down moves the needle up');
    assert.ok(pannedUp.f > fit.f, 'panning the map up moves the needle down');
    assert.notEqual(pannedDown.needleY, fit.needleY);
    assert.notEqual(pannedDown.trackY, fit.trackY);
    assert.notEqual(
      rulerTickY(0.5 * pannedDown.docH, pannedDown.trackY),
      rulerTickY(0.5 * fit.docH, fit.trackY),
      'fixed ticks move with the pan'
    );

    const shortFit = rulerViewYForWorldCentre(0, stageH, 1);
    const short = rulerGeometry(shortFit, 1, stageH, -50, 50, edgePad);
    assert.ok(near(rulerTickY(short.f * short.docH, short.trackY), short.needleY, 1e-7),
      'maps shorter than the stage still align normally');
    assert.ok(short.docH < short.vh);
  });

  test('the visible-span bracket follows the needle and clamps to the rail', () => {
    const geom = rulerMap(800, 12);
    const mid = rulerBracketRect(geom, 0.5, 1600, 800);
    assert.ok(near(mid.height, (800 / 1600) * geom.span));
    assert.ok(near(mid.top + mid.height / 2, geom.base + 0.5 * geom.span));
    const top = rulerBracketRect(geom, 0, 1600, 800);
    assert.ok(near(top.top, geom.base));
    const bottom = rulerBracketRect(geom, 1, 1600, 800);
    assert.ok(near(bottom.top + bottom.height, geom.base + geom.span));
    const short = rulerBracketRect(geom, 0.5, 300, 800);
    assert.ok(near(short.height, geom.span), 'a view taller than the document brackets the whole rail');
    assert.ok(near(short.top, geom.base));
  });

  test('pointer rail coordinates map onto progress and clamp at the ends', () => {
    const geom = rulerMap(800, 12);
    assert.equal(rulerYToFraction(geom.base, geom), 0);
    assert.equal(rulerYToFraction(geom.base + geom.span / 2, geom), 0.5);
    assert.equal(rulerYToFraction(geom.base + geom.span, geom), 1);
    assert.equal(rulerYToFraction(geom.base - 50, geom), 0);
    assert.equal(rulerYToFraction(geom.base + geom.span + 50, geom), 1);
  });

  test('velocity smoothing is frame-rate independent and decays the same way', () => {
    let a = 0, b = 0;
    for (let i = 0; i < 60; i++) a = rulerSmoothVelocity(a, 1200 / 60, 1 / 60);
    for (let i = 0; i < 120; i++) b = rulerSmoothVelocity(b, 1200 / 120, 1 / 120);
    assert.ok(Math.abs(a - 1200) < 5);
    assert.ok(Math.abs(b - 1200) < 5);
    assert.ok(Math.abs(a - b) < 10, 'different frame rates settle on the same speed');
    let decayed = 1200;
    for (let i = 0; i < 60; i++) decayed = rulerSmoothVelocity(decayed, 0, 1 / 60);
    assert.ok(Math.abs(decayed) < 5, 'zero movement decays the velocity');
    assert.ok(rulerSmoothVelocity(0, -50, 0.016) < 0, 'reverse pan keeps its sign');
    assert.ok(Number.isFinite(rulerSmoothVelocity(0, 10, 0)), 'bad dt does not produce NaN');
  });

  test('ticks stretch near the needle in proportion to pan speed', () => {
    assert.equal(rulerTickStretch(0, 0, 3000, 180), 1);
    assert.ok(near(rulerTickStretch(0, 0, 1000, 180), 1 / 3));
    assert.ok(near(rulerTickStretch(0, 0, 9000, 180), 1), 'speed is clamped at 3000px/s');
    assert.ok(near(rulerTickStretch(90, 0, 3000, 180), 0.25), 'falloff is quadratic');
    assert.equal(rulerTickStretch(180, 0, 3000, 180), 0);
    assert.equal(rulerTickStretch(300, 0, 3000, 180), 0);
    assert.equal(rulerTickStretch(0, 0, 3000, 0), 0);
    assert.ok(near(rulerTickStretch(-90, 0, -3000, 180), 0.25), 'absolute distance and speed');

    const resting = rulerTickStyle(0, 0.4, 0.6);
    assert.equal(resting.scaleX, 1);
    assert.equal(resting.opacity, 0.4);
    const stretched = rulerTickStyle(1, 0.4, 0.6);
    assert.ok(near(stretched.scaleX, 1.6));
    assert.ok(near(stretched.opacity, 1));
    assert.ok(rulerTickStyle(0.5, 0.8, 0.6).opacity <= 1);
  });

  test('needle fade, readout placement, percentage digits and jump duration', () => {
    assert.equal(rulerNeedleOpacity(0, 3), 0);
    assert.ok(near(rulerNeedleOpacity(0.015, 3), 0.5));
    assert.equal(rulerNeedleOpacity(0.05, 3), 1);
    assert.equal(rulerNeedleOpacity(0.05, 0), 1);

    assert.equal(rulerReadoutAbove(500, 800), false);
    assert.equal(rulerReadoutAbove(774, 800), false);
    assert.equal(rulerReadoutAbove(775, 800), true, 'flips above near the bottom');

    assert.equal(rulerPercent(0), 0);
    assert.equal(rulerPercent(0.499), 50);
    assert.equal(rulerPercent(1), 100);
    assert.equal(rulerPercent(2), 100);
    assert.equal(rulerDigits(0), '000');
    assert.equal(rulerDigits(7), '007');
    assert.equal(rulerDigits(50), '050');
    assert.equal(rulerDigits(100), '100');
    assert.equal(rulerDigits(999), '100');

    const jump10 = rulerJumpMs(10, 800, 1.25);
    const nearest = rulerJumpMs(0, 800, 1.25);
    const far = rulerJumpMs(5000, 800, 1.25);
    assert.ok(near(nearest, 0.4 * 1.25 * 1000));
    assert.ok(near(far, 1.25 * 1000));
    assert.ok(jump10 >= nearest && jump10 < rulerJumpMs(200, 800, 1.25));
    assert.ok(near(rulerJumpMs(1000, 800, 1.25), 1.25 * (0.4 + 0.6 * (1000 / 2000)) * 1000));
    assert.equal(rulerJumpMs(-5000, 800, 1.25), far, 'distance is absolute');

    assert.equal(rulerEaseOutExpo(0), 0);
    assert.equal(rulerEaseOutExpo(1), 1);
    assert.equal(rulerEaseOutExpo(2), 1);
    assert.equal(rulerEaseOutExpo(-1), 0);
    assert.ok(near(rulerEaseOutExpo(0.5), 1 - Math.pow(2, -5)));
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const v = rulerEaseOutExpo(i / 20);
      assert.ok(v >= prev);
      prev = v;
    }
  });

  test('mode logic hides on mobile/coarse and falls back to static under reduced motion', () => {
    assert.equal(rulerModeFor(true, true, false), null);
    assert.equal(rulerModeFor(true, true, true), null);
    assert.equal(rulerModeFor(false, false, false), null);
    assert.equal(rulerModeFor(false, true, false), 'full');
    assert.equal(rulerModeFor(false, true, true), 'static');
    assert.equal(clamp01(-1), 0);
    assert.equal(clamp01(2), 1);
  });
});

describe('research-scholar ruler branch names', () => {
  test('the rail hides when the map fits on screen, wherever it is panned to', () => {
    assert.equal(rulerMapFits(400, 800), true);
    assert.equal(rulerMapFits(800, 800), true);
    assert.equal(rulerMapFits(801, 800), false);
    const sync = extractFunction('_syncScholarRuler');
    assert.ok(sync.includes('rulerMapFits((b.maxY - b.minY) * view.k, vh)'));
  });

  test('names keep their place when there is room and are spaced when there is not', () => {
    assert.deepEqual(rulerSpread([100, 200, 300], 0, 400, 20), [100, 200, 300]);
    const out = rulerSpread([100, 100, 105, 395, 399], 0, 400, 20);
    for (let i = 1; i < out.length; i++) assert.ok(out[i] - out[i - 1] >= 20, out.join());
    assert.ok(out[0] >= 0 && out.at(-1) <= 400);
    assert.deepEqual(rulerSpread([-500, 900], 0, 400, 20), [0, 400], 'off-screen names wait at the edges');
    assert.deepEqual(rulerSpread([], 0, 400, 20), []);
    assert.deepEqual(rulerSpread([5], 10, 0, 20), [null], 'no room at all shows nothing');
  });

  test('more names than fit keeps an even sample including both ends', () => {
    const ys = Array.from({ length: 50 }, (_, i) => i * 8);
    const out = rulerSpread(ys, 0, 400, 20);
    const kept = out.filter(y => y != null);
    assert.equal(kept.length, 21);
    assert.ok(out[0] != null && out[49] != null);
    for (let i = 1; i < kept.length; i++) assert.ok(kept[i] - kept[i - 1] >= 20 - 1e-9);
  });

  test('at rest only on-screen names and the nearest few past each edge show', () => {
    const ys = [-400, -300, -200, -100, 50, 150, 500, 600, 700, 800];
    assert.deepEqual(rulerAtRest(ys, 0, 400, 3),
      [false, true, true, true, true, true, true, true, true, false]);
    assert.deepEqual(rulerAtRest([], 0, 400, 3), []);
  });

  test('names are buttons outside the scrollbar, cleaned up with it', () => {
    const ensure = extractFunction('_ensureScholarRuler');
    assert.ok(ensure.includes("document.createElement('nav')"));
    assert.ok(ensure.includes('document.body.appendChild(_rulerBranchBox)'));
    assert.ok(extractFunction('_syncRulerBranches').includes('syncNodeButtons(') && extractFunction('syncNodeButtons').includes("createElement('button')"));
    assert.ok(extractFunction('_destroyScholarRuler').includes('_rulerBranchBox.remove()'));
    assert.ok(extractFunction('updateMinimap').includes('_syncRulerBranches()'));
  });
});

describe('research-scholar ruler wiring', () => {
  test('the look registry still mounts only page-layer and applyLook mounts the ruler', () => {
    const LOOK_FX = extractConst('LOOK_FX');
    assert.deepEqual(LOOK_FX['research-scholar'], ['page-layer']);
    const look = extractFunction('applyLook');
    const fxAt = look.indexOf('_syncLookFx();');
    const rulerAt = look.indexOf('_syncScholarRulerLook();');
    assert.ok(fxAt >= 0 && rulerAt > fxAt, 'applyLook syncs the look, then mounts/tears down the ruler');
    const syncLook = extractFunction('_syncScholarRulerLook');
    assert.ok(syncLook.includes("look !== 'research-scholar'"));
    assert.ok(syncLook.includes('_destroyScholarRuler()'));
    assert.ok(syncLook.includes('_ensureScholarRuler()'));
    const ensure = extractFunction('_ensureScholarRuler');
    assert.match(ensure, /className\s*=\s*'scholar-ruler'/);
    assert.ok(ensure.includes("root.setAttribute('role', 'scrollbar')"));
    assert.ok(ensure.includes("root.setAttribute('aria-controls', 'viewport')"));
    assert.ok(ensure.includes("root.setAttribute('aria-orientation', 'vertical')"));
    assert.ok(ensure.includes("root.setAttribute('aria-valuemin', '0')"));
    assert.ok(ensure.includes("root.setAttribute('aria-valuemax', '100')"));
    assert.ok(ensure.includes("root.setAttribute('aria-valuenow', '0')"));
    assert.ok(ensure.includes("root.setAttribute('aria-label', 'Page position')"));
    assert.ok(ensure.includes("root.tabIndex = 0"));
  });

  test('ticks are built per minor percentage and labelled every fifth', () => {
    const ensure = extractFunction('_ensureScholarRuler');
    assert.ok(ensure.includes('raw <= 100 + 1e-6'));
    assert.ok(ensure.includes('raw += SCHOLAR_RULER.minorPct'));
    assert.ok(ensure.includes('pct % SCHOLAR_RULER.labelPct'));
    assert.ok(ensure.includes('scholar-tick-label'));
    assert.ok(ensure.includes('scholar-tick-line'));
    assert.ok(ensure.includes('scholar-digit-col'));
  });

  test('every pan, minimap update and stage resize refreshes the ruler', () => {
    assert.match(extractFunction('applyView'), /_syncScholarRuler\(\)/);
    const minimap = extractFunction('updateMinimap');
    assert.match(minimap, /_scholarBounds\s*=\s*\{\s*minY:\s*miny,\s*maxY:\s*maxy\s*\}/);
    assert.ok(minimap.includes('_syncScholarRuler()'));
    assert.ok(extractFunction('_markStage').includes('_syncScholarRuler()'));
    const sync = extractFunction('_syncScholarRuler');
    assert.ok(sync.includes('rulerGeometry(view.y, view.k, vh, b.minY, b.maxY, SCHOLAR_RULER.edgePad)'));
    assert.ok(sync.includes('rulerSmoothVelocity(st.vel, delta, dt)'));
    assert.ok(sync.includes("root.setAttribute('aria-valuenow', String(pct))"));
  });

  test('tick stretch, intro cascade and reduced-motion static mode are in the frame loop', () => {
    const apply = extractFunction('_applyScholarRulerFrame');
    assert.ok(apply.includes('rulerTickStretch(t.docY, needleDocY, vel, SCHOLAR_RULER.velRadius)'));
    assert.ok(apply.includes('rulerTickStyle(r, t.alpha, SCHOLAR_RULER.velMax)'));
    assert.ok(apply.includes('SCHOLAR_RULER.introDur'));
    assert.ok(apply.includes('SCHOLAR_RULER.introStagger'));
    assert.ok(apply.includes('full && st.introDone ? st.vel : 0'), 'static ticks never stretch');
    const frame = extractFunction('_rulerFrameScholar');
    assert.ok(frame.includes('_rulerChaseScrub(dt)'));
    assert.ok(frame.includes('SCHOLAR_RULER.zoomLerp'));
    assert.ok(frame.includes('Math.exp(-6 * dt)'));
    const sync = extractFunction('_syncScholarRuler');
    assert.ok(sync.includes("const reduced = mode === 'static'"));
    assert.ok(sync.includes('st.vel = 0'));
    assert.ok(sync.includes('_clearScholarPointer()'));
    assert.ok(sync.includes('_stopScholarRulerAnim()'));
  });

  test('pointer scrubbing, click jumps, keyboard access and the website easing are wired', () => {
    const wire = extractFunction('_wireScholarRuler');
    assert.ok(wire.includes("root.addEventListener('pointerenter'"));
    assert.ok(wire.includes("root.addEventListener('pointerleave'"));
    assert.ok(wire.includes("root.addEventListener('pointermove'"));
    assert.ok(wire.includes("root.addEventListener('pointerdown'"));
    assert.ok(wire.includes("root.addEventListener('pointerup'"));
    assert.ok(wire.includes("root.addEventListener('pointercancel'"));
    assert.ok(wire.includes("root.addEventListener('keydown'"));
    const guards = (wire.match(/if\(!fullMode\(\)\) return;/g) || []).length;
    assert.ok(guards >= 4, 'static mode ignores pointer interaction');
    assert.ok(wire.includes('_rulerScrubTo(rulerYToFraction(y, geomNow()))'));
    assert.ok(wire.includes('_rulerJumpTo(rulerYToFraction(clampedY(e), geomNow()))'));
    assert.ok(wire.includes('dragMoved <= 4'));
    assert.ok(wire.includes('_rulerSetToFraction(f)'));
    assert.ok(wire.includes('ArrowUp') && wire.includes('PageDown') && wire.includes('Home') && wire.includes('End'));

    const jump = extractFunction('_rulerJumpTo');
    assert.ok(jump.includes('rulerJumpMs(y - view.y, vh, SCHOLAR_RULER.jumpDur)'));
    assert.ok(jump.includes('rulerEaseOutExpo'));
    const anim = extractFunction('animateViewTo');
    assert.ok(anim.includes('easeFn'));
    assert.ok(anim.includes('typeof easeFn'), 'the default cubic easing is kept for other callers');
    assert.ok(anim.includes('prefers-reduced-motion'), 'reduced motion jumps without a tween');
  });

  test('the shipped stylesheet has the rail, ticks, bracket, ghost, readout and media guards', () => {
    assert.ok(CSS.includes('.scholar-ruler{'));
    assert.ok(CSS.includes('.scholar-ruler.is-visible{ display:block; }'));
    assert.ok(CSS.includes('position:fixed;'));
    assert.ok(CSS.includes('width:60px;'));
    assert.ok(CSS.includes('calc(100dvh / var(--ui-zoom, 1))'));
    assert.ok(CSS.includes('backdrop-filter:blur(9px)'));
    assert.ok(CSS.includes('color-mix(in srgb, var(--paper) 55%, transparent)'));
    assert.ok(CSS.includes('.scholar-tick-line{'));
    assert.ok(CSS.includes('width:10px;'));
    assert.ok(CSS.includes('.scholar-tick-line.major{ width:20px; }'));
    assert.ok(CSS.includes('right:24px;'));
    assert.ok(CSS.includes('font-size:9px;'));
    assert.ok(CSS.includes('letter-spacing:.08em;'));
    assert.ok(CSS.includes('box-shadow:0 0 6px var(--accent);'));
    assert.ok(CSS.includes('height:3px;'));
    assert.ok(CSS.includes('@media (max-width:1023px), (pointer:coarse), (hover:none)'));
    assert.ok(CSS.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(CSS.includes('.scholar-ruler *{ transition:none !important; animation:none !important; }'));
    assert.ok(CSS.includes('@media print'));
  });

  test('digit strips slide inside a fixed clip instead of clipping themselves', () => {
    const rule = (sel) => CSS.slice(CSS.indexOf('  ' + sel + '{')).split('}')[0];
    assert.match(rule('.scholar-digits'), /overflow:hidden/);
    assert.doesNotMatch(rule('.scholar-digit-col'), /overflow|height/,
      'a clip on the moving strip moves away with it and blanks every digit but 0');
  });

  test('the rail stays under the floating hint and toolbars so it never covers their buttons', () => {
    const z = (sel) => Number(CSS.slice(CSS.indexOf('  ' + sel + '{')).split('}')[0].match(/z-index:(\d+)/)[1]);
    assert.ok(z('.scholar-ruler') < 20);
  });

  test('the ruler uses transforms and opacity only, and the files have no em dash', () => {
    const rulerCss = CSS.slice(CSS.indexOf('  .scholar-ruler{'), CSS.indexOf('/* A sonar ping'));
    assert.ok(rulerCss.length > 500);
    const baseRulerCss = rulerCss.split('@media')[0];
    const transitions = baseRulerCss.match(/transition:[^;]*;/g) || [];
    assert.equal(transitions.length, 1, 'only the readout digit roll transitions');
    assert.equal(transitions[0], 'transition:transform .18s cubic-bezier(.2,.8,.2,1);');
    assert.ok(!/(?<!-)animation\s*:/.test(rulerCss.replace(/animation:none !important;/g, '')),
      'no CSS keyframe animation on the ruler');
    assert.equal(/[\u2014]/.test(APP), false);
    assert.equal(/[\u2014]/.test(CSS), false);
  });
});
