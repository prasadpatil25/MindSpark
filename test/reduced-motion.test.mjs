// "Reduce motion" on the device must stop everything that moves, not most of it.
// The stylesheet restates transitions per layout, so an element could be handled
// in one place and slide again in another: the outline dock, the breadcrumb and
// the Markdown pane on a phone all did. This walks every rule in styles.css.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, decls, spec, cmpSpec } from './helpers/css-audit.mjs';
import { APP } from './helpers/cloudstore-harness.mjs';

const MEDIA = /^@media \(prefers-reduced-motion: ?reduce\)\s*/;
const strip = s => s.replace(/^@(media|supports)[^)]*\)(\s*and\s*\([^)]*\))*\s*/, '');
const sels = r => strip(r.sel).split(/\s*,\s*/);

// What the reduced-motion blocks switch off, by property.
const off = { transition: [], animation: [] };
for (const r of RULES) {
  if (!MEDIA.test(r.sel)) continue;
  const d = decls(r.body);
  for (const p of ['transition', 'animation']) {
    if (!/^none/.test(d[p] || '')) continue;
    const important = new RegExp(p + '\\s*:\\s*none\\s*!important').test(r.body);
    for (const s of sels(r)) off[p].push({ s, important, i: r.i });
  }
}
// The element a selector is about, without the layout or state around it.
const subject = s => s.split(/\s+/).pop().replace(/:(not|is|where|has)\([^)]*\)/g, '').replace(/:(hover|focus|active)\b/g, '');
const parts = s => subject(s).match(/::?[\w-]+|[.#][\w-]+|\*/g) || [];
function stopped(prop, sel, i) {
  return off[prop].some(o => {
    const same = o.s === sel || (o.s.endsWith(' *') && sel.startsWith('.scholar-'))
      || parts(o.s).every(p => parts(sel).includes(p)) && parts(o.s).length;
    if (!same) return false;
    return o.important || cmpSpec(spec(o.s), spec(sel)) > 0 || (cmpSpec(spec(o.s), spec(sel)) === 0 && o.i > i);
  });
}
// Whole property names (border-bottom-color is a colour), and the short form
// "transition:.15s", which names none and so animates them all.
const MOVES = /(?<![-\w])(transform|width|height|left|right|top|bottom|margin|padding|all)(?![-\w])|^\s*\.?\d/;
// Looks pause through <html data-still> instead (look-motion.test.mjs).
const LOOK_LAYER = /wave-layer|swell-layer|\.stage::(before|after)/;
// Opacity only: a dialog or menu appearing in place.
const FADES = /^(fadeIn|pop)\b/;

describe('reduced motion stops everything that moves', () => {
  const moving = RULES.filter(r => !MEDIA.test(r.sel)).flatMap(r => {
    const d = decls(r.body);
    const out = [];
    if (d.transition && MOVES.test(d.transition)) out.push('transition');
    if (d.animation && !/^none/.test(d.animation) && !FADES.test(d.animation)) out.push('animation');
    return out.flatMap(p => sels(r).filter(s => !LOOK_LAYER.test(s)).map(s => ({ p, s, i: r.i })));
  });

  test('the walk finds the rules it is meant to check', () => {
    assert.ok(moving.length >= 20, String(moving.length));
    for (const s of ['#outlinePane', '.breadcrumb', '.collab-cursor', '.node.link-source']) {
      assert.ok(moving.some(m => m.s === s), s);
    }
  });
  test('a row of themes jumps instead of gliding when it is scrolled', () => {
    const r = RULES.find(x => MEDIA.test(x.sel) && /tp-scroll-row/.test(x.sel));
    assert.equal(r && decls(r.body)['scroll-behavior'], 'auto');
    assert.match(APP, /row\.scrollBy\(\{[^}]*behavior:_reducedMotionQ && _reducedMotionQ\.matches \? 'auto' : 'smooth'\}\)/);
  });
  test('each one is switched off, by a rule strong enough to win', () => {
    const missed = moving.filter(m => !stopped(m.p, m.s, m.i)).map(m => m.p + ': ' + m.s);
    assert.deepEqual(missed, [], 'still moving under prefers-reduced-motion');
  });
});
