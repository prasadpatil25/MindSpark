// Display-size options and auto-scale range in the theme panel, plus the
// pre-paint boot.js copy of the formula. boot.js runs before app.js so the
// two formulas have to stay numerically identical; this runs the real boot
// source in a tiny stub context instead of comparing strings.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractConst, extractFunction, loadFns } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const BOOT = readFileSync(join(ROOT, 'public', 'boot.js'), 'utf8');
const CSS = readFileSync(join(ROOT, 'public', 'styles.css'), 'utf8');
const RANGE = extractConst('UI_SCALE_RANGE');

function makeStorage(saved) {
  return {
    getItem(key) { return key === 'mindspark:uiScale' ? saved : null; },
  };
}

function loadScale(saved, width = 1600, height = 900) {
  const storage = makeStorage(saved);
  const win = { innerWidth: width, innerHeight: height };
  const fns = loadFns(['autoScaleForViewport', 'isUiScaleAuto', 'getUiScale'], {
    UI_SCALE_RANGE: RANGE,
    localStorage: storage,
    window: win,
  });
  return { ...fns, storage, win };
}

function runBoot(width, height, saved = null) {
  const props = {};
  const style = {
    zoom: '',
    setProperty(k, v) { props[k] = v; },
  };
  const win = { innerWidth: width, innerHeight: height };
  const doc = {
    documentElement: { style },
    getElementById() { return null; },
  };
  new Function('window', 'document', 'localStorage', BOOT)(win, doc, makeStorage(saved));
  return { scale: win.__prePaintScale, zoom: style.zoom, props };
}

describe('UI scale range and options', () => {
  test('auto scale rises from 80% to 100% and clamps at both ends', () => {
    assert.deepEqual(RANGE, {
      minW: 1265, maxW: 2545, minH: 570, maxH: 1305,
      minS: 0.8, maxS: 1.0,
    });
    const { autoScaleForViewport } = loadScale(null);
    assert.ok(Math.abs(autoScaleForViewport(1265, 570) - 0.8) < 1e-12);
    assert.ok(Math.abs(autoScaleForViewport(2545, 1305) - 1) < 1e-12);
    assert.ok(Math.abs(autoScaleForViewport(1905, 937.5) - 0.9) < 1e-12,
      'midpoint is 80% + 0.5 * 20% = 90%');
    assert.equal(autoScaleForViewport(1000, 400), 0.8);
    assert.equal(autoScaleForViewport(4000, 2000), 1, 'Auto never enlarges: above 100% is a choice');
    assert.equal(autoScaleForViewport(2545, 570), 0.8, 'the constrained axis decides');
    assert.equal(autoScaleForViewport(1265, 1305), 0.8, 'the constrained axis decides');
  });

  test('saved explicit scales include 150% and 200% and auto stays at 100% or below', () => {
    assert.equal(loadScale('1.5').getUiScale(), 1.5);
    assert.equal(loadScale('2').getUiScale(), 2);
    assert.equal(loadScale('1.5').isUiScaleAuto(), false);
    assert.equal(loadScale('2').isUiScaleAuto(), false);
    assert.equal(loadScale(null).isUiScaleAuto(), true);
    assert.equal(loadScale(null, 2545, 1305).getUiScale(), 1);
    assert.equal(loadScale('bogus').isUiScaleAuto(), true, 'an invalid stored value falls back to auto');
  });

  test('the theme panel renders Auto plus the 80-200 options in one row', () => {
    const m = APP.match(/<div class="tp-scale">[\s\S]*?<\/div>/);
    assert.ok(m, 'the display-size control markup is present');
    assert.ok(m[0].includes('data-scale="auto"'));
    assert.match(APP, /\[80,90,100,110,125,150,200\]\.map\(p=>/);
    assert.ok(m[0].includes('data-scale="${p}"'));
    assert.ok(m[0].includes('${p}%'));
    assert.match(CSS, /\.theme-panel \.tp-scale\{\s*display:flex;\s*flex-wrap:wrap;/);
  });

  test('the Auto button names the size Auto comes to', () => {
    const { autoScaleLabel } = loadFns(['autoScaleForViewport', 'autoScaleLabel'], {
      UI_SCALE_RANGE: RANGE, window: { innerWidth: 2552, innerHeight: 1260 },
    });
    assert.equal(autoScaleLabel(), 'Auto (99%)');
    assert.ok(APP.includes('data-scale="auto">${autoScaleLabel()}</button>'));
  });

  test('boot.js paints the same scale as app.js before first paint', () => {
    const { autoScaleForViewport } = loadScale(null);
    for (const [w, h] of [[1265, 570], [1905, 937.5], [2545, 1305], [1000, 400], [4000, 2000], [1800, 700]]) {
      const booted = runBoot(w, h);
      assert.ok(Math.abs(booted.scale - autoScaleForViewport(w, h)) < 1e-12,
        `boot and app disagree at ${w}x${h}`);
    }
    assert.equal(runBoot(1265, 570).scale, 0.8);
    assert.equal(runBoot(2545, 1305).scale, 1);
    assert.equal(runBoot(2545, 1305).zoom, '', '100% does not set a zoom style');
    assert.equal(runBoot(1265, 570).zoom, '0.8');
  });

  test('boot.js honours a saved 150% or 200% before painting', () => {
    const at150 = runBoot(1265, 570, '1.5');
    assert.equal(at150.scale, 1.5);
    assert.equal(at150.zoom, '1.5');
    assert.equal(at150.props['--ui-zoom'], '1.5');
    const at200 = runBoot(1265, 570, '2');
    assert.equal(at200.scale, 2);
    assert.equal(at200.zoom, '2');
    assert.equal(at200.props['--ui-zoom'], '2');
    const at100 = runBoot(2545, 1305, '1');
    assert.equal(at100.scale, 1);
    assert.equal(at100.zoom, '', '100% does not set a zoom style');
  });

  test('scale controls keep the saved value within the supported 50-200% range', () => {
    const setUi = extractFunction('setUiScale');
    assert.match(setUi, /Math\.min\(2,\s*Math\.max\(0\.5,\s*v\|\|1\)\)/);
    assert.ok(setUi.includes("localStorage.setItem('mindspark:uiScale'"));
    const apply = extractFunction('applyUiScale');
    assert.ok(apply.includes("document.documentElement.style.zoom = z!==1 ? String(z) : '';"));
    assert.ok(apply.includes("document.documentElement.style.setProperty('--ui-zoom', String(z));"));
    assert.match(apply, /const z = \(v && v>=0\.5 && v<=2\) \? v : 1;/);
  });
});
