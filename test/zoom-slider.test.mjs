// The overview card's zoom slider (Modern bars) is a direct camera control: the
// thumb position IS the zoom level. setZoom() eases for the +/- buttons and the
// % readout, and applyView() writes the live zoom back into the slider every
// frame. Routing the slider's `input` through that ease made the thumb fight the
// drag: each event animated from the in-flight zoom and the value was overwritten
// with the lagging one, so the control visibly stepped backwards. The slider has
// to take the immediate path.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFns } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

function harness() {
  const view = { x: 100, y: 50, k: 0.5 };
  const calls = [];
  const fns = loadFns(['setZoom'], {
    _viewAnimRAF: 7,
    cancelAnimationFrame: id => calls.push('cancel:' + id),
    _stageSize: () => ({ w: 1000, h: 800 }),
    view,
    userZoom: null,
    applyView: () => calls.push('apply'),
    animateViewTo: () => calls.push('animate'),
    saveMapView: () => calls.push('save'),
  });
  return { view, calls, ...fns };
}

describe('overview zoom slider', () => {
  test('the slider drives setZoom immediately', () => {
    assert.match(
      APP,
      /\$\('#zoomSlider'\)\?\.addEventListener\('input',\s*e=>\{\s*setZoom\(parseInt\(e\.target\.value,10\),\s*true\);\s*\}\)/
    );
  });

  test('immediate setZoom moves the camera in the same call, without animating', () => {
    const { view, calls, setZoom } = harness();
    setZoom(200, true);
    assert.deepEqual(view, { x: -1100, y: -1000, k: 2 });
    assert.deepEqual(calls, ['cancel:7', 'apply', 'save'],
      'a running tween is cancelled first, or its next frame overwrites the slider zoom');
  });

  test('the default path still animates (buttons and the % readout)', () => {
    const { view, calls, setZoom } = harness();
    setZoom(200);
    assert.equal(view.k, 0.5, 'the camera must not jump before the tween runs');
    assert.deepEqual(calls, ['animate']);
  });
});
