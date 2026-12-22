// The theme panel switch for look animations, and the badge on the looks
// that move. Both are read from the shipped app.js and styles.css.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractConst, extractFunction, loadFns } from './helpers/load-app-fns.mjs';

const read = f => readFileSync(new URL('../public/' + f, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const APP = read('app.js'), CSS = read('styles.css');

function motion(saved, reduced) {
  const store = new Map(saved == null ? [] : [['mindspark:lookMotion', saved]]);
  return loadFns(['lookMotionOn', 'lookStill'], {
    LOOK_MOTION_KEY: extractConst('LOOK_MOTION_KEY'),
    localStorage: { getItem: k => store.has(k) ? store.get(k) : null },
    _reducedMotionQ: { matches: reduced },
  });
}

test('look animations are on by default, and still when off or when the device asks', () => {
  assert.equal(motion(null, false).lookStill(), false);
  assert.equal(motion('off', false).lookStill(), true);
  assert.equal(motion(null, true).lookStill(), true, 'the device setting wins over the default');
  assert.equal(motion('off', true).lookStill(), true);
  assert.equal(motion('anything else', false).lookMotionOn(), true);
});

test('one switch reaches the CSS, the canvas loop and the ruler', () => {
  assert.match(extractFunction('applyLookMotion'), /toggleAttribute\('data-still', lookStill\(\)\)/);
  assert.match(extractFunction('_fxShouldRun'), /!lookStill\(\)/);
  assert.match(extractFunction('_rulerReducedMotion'), /lookStill\(\)/);
  assert.match(extractFunction('applyLook'), /applyLookMotion\(\);[\s\S]*_syncLookFx\(\)/, 'set before the layers mount');
  assert.ok(!/@media \(prefers-reduced-motion: ?reduce\)\{[^}]*(matrix-rain|wave-layer|studio-layer|mountain-layer)/.test(CSS),
    'the layers are stilled in one place, through data-still, not also by a media query');
  for (const layer of ['wave-layer', 'swell-layer', 'mountain-layer', 'studio-layer', 'matrix-rain'])
    assert.match(CSS, new RegExp(':root\\[data-still\\] \\.' + layer + '\\b'), layer);
});

test('the switch is a labelled pair of buttons, and the choice is a PREFS row', () => {
  assert.match(APP, /role="group" aria-labelledby="tpMotionLabel"/);
  assert.match(APP, /class="motion-opt[^"]*" data-motion="\$\{v\}" aria-pressed=/);
  assert.match(APP, /key:'mindspark:lookMotion'/);
});

test('the badge marks exactly the looks whose scenery moves', () => {
  const LOOK_FX = extractConst('LOOK_FX'), PAN_LAYERS = extractConst('PAN_LAYERS');
  const { lookAnimates } = loadFns(['lookAnimates'], { LOOK_FX, PAN_LAYERS });
  const moving = extractConst('LOOKS').map(l => l.id).filter(lookAnimates).sort();
  assert.deepEqual(moving, ['matrix', 'mountain', 'sailboat', 'studio']);
  assert.match(APP, /lookAnimates\(l\.id\) \? '<span class="look-moves" aria-hidden="true"/);
  assert.match(APP, /<span class="sr-only">, animated<\/span>/, 'a screen reader hears it too');
});

// On a phone every theme panel grid gets two fixed columns. The colour theme
// row scrolls sideways instead, and kept those two columns: its first four
// cards were squeezed to about 15px.
test('the two-row colour theme strip clears the phone grid columns', () => {
  const at = CSS.indexOf('.theme-panel-large .tp-grid.tp-scroll-row.tp-scroll-2rows{');
  assert.match(CSS.slice(at, CSS.indexOf('}', at)), /grid-template-columns:none;/);
});
