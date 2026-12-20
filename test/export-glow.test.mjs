// The PNG export paints the stage glow on a canvas, which interpolates towards
// the keyword `transparent` as transparent black: the exported paper came out
// grey. It has to fade to the glow's own colour instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, loadFns } from './helpers/load-app-fns.mjs';

const { glowFadeStop } = loadFns(['glowFadeStop']);

test('the glow fades to its own colour at zero alpha', () => {
  assert.equal(glowFadeStop('rgba(255,250,240,.7)'), 'rgba(255,250,240,0)');
  assert.equal(glowFadeStop('rgba(12, 34, 56, 0.25)'), 'rgba(12,34,56,0)');
  assert.equal(glowFadeStop('rgb(1,2,3)'), 'rgba(1,2,3,0)');
});

test('the export never fades a gradient to the transparent keyword', () => {
  const fn = extractFunction('exportPNG');
  assert.match(fn, /glowFadeStop\(m\[0\]\)/);
  assert.doesNotMatch(fn, /addColorStop\([^)]*'transparent'\)/);
});
