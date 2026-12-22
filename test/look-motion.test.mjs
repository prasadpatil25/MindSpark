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
  for (const layer of ['wave-layer-far', 'swell-layer'])
    assert.match(CSS, new RegExp(':root\\[data-still\\] \\.' + layer + '\\{ animation-play-state:paused'), layer);
});

// Still means stopped, not gone: the boats, gondolas, rain and hatch stay.
test('nothing is hidden when look animations are still', () => {
  const rules = [...CSS.matchAll(/([^{}]*\[data-still\][^{}]*)\{([^}]*)\}/g)];
  assert.ok(rules.length >= 3);
  for (const [, sel, body] of rules)
    assert.ok(!/display:\s*none|visibility:\s*hidden|opacity:\s*0\b/.test(body), sel.trim() + ' hides it');
});

test('the gondolas start with both cabins in view', () => {
  const t0 = Number(/_drawGondolas\.t=(\d+);/.exec(APP)[1]);
  const along = [t0 / 22000, 1.5 - t0 / 22000].map(p => ((p % 1) + 1) % 1);
  for (const p of along) assert.ok(p > 0.05 && p < 0.95, String(along));
  assert.ok(Math.abs(along[0] - along[1]) > 0.2, 'apart, not overlapping: ' + along);
});

test('one button beside the Look settings cog, and the choice is a PREFS row, not map JSON', () => {
  assert.match(APP, /data-cog="look" title="Look settings \(JSON\)">\\u2699<\/button>\n\s*<button class="tp-motion" type="button">/);
  assert.ok(!/motion-opt|tpMotionLabel/.test(APP + CSS), 'the old section is gone');
  assert.match(APP, /key:'mindspark:lookMotion'/);
  assert.ok(!/motion/.test(JSON.stringify(extractConst('LOOK_CONFIG_DEFAULTS'))), 'a personal choice, never saved into a shared map');
});

test('the button says what holds the looks still', () => {
  const { lookMotionButtonState: s } = loadFns(['lookMotionButtonState']);
  assert.deepEqual(s(true, false), { pressed: true, paused: false, label: 'Look animations: on' });
  assert.deepEqual(s(false, false), { pressed: false, paused: true, label: 'Look animations: off' });
  assert.deepEqual(s(true, true), { pressed: true, paused: true, label: 'Look animations: off, because your device asks for less motion' });
  assert.equal(s(false, true).label, 'Look animations: off');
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
