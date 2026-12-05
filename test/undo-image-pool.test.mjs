// Undo keeps up to 50 entries, and each was a full JSON copy of the map,
// attached images included: a map with a few photos held fifty copies of them
// in memory. An image now goes into an entry as {"$hi":key}, its data kept once
// in histImages. Driven through the real pushHistory() / undo() / redo().
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, extractConst } from './helpers/load-app-fns.mjs';

function harness() {
  const map = { id: 'm', rootId: 'r', title: 'T', layout: 'balanced',
    nodes: { r: { id: 'r', text: 'Root', parent: null } } };
  const api = new Function('$', 'autoLayout', 'updateUndo',
    `let map = arguments[3]; let history = [], hpos = -1;
     const scheduleSave = () => {}, mdMode = false, _mdSyncing = false, syncTextFromMap = () => {};
     const HIST_IMG_MIN = ${extractConst('HIST_IMG_MIN')};
     const histImages = { byKey:new Map(), byUrl:new Map(), next:1, chars:0, keptChars:0, pushes:0 };
     ${extractFunction('histPackNodes')}
     ${extractFunction('histUnpackNodes')}
     ${extractFunction('histPruneImages')}
     ${extractFunction('historySnapshot')}
     ${extractFunction('pushHistory')}
     ${extractFunction('restore')}
     ${extractFunction('undo')}
     ${extractFunction('redo')}
     return { pushHistory, undo, redo, histImages, get map(){ return map; }, get history(){ return history; } };`)(
    () => ({ value: '' }), () => {}, () => {}, map);
  return { api, map };
}
const photo = (c, n = 200000) => 'data:image/png;base64,' + c.repeat(n);
const historyChars = api => api.history.reduce((n, s) => n + s.length, 0);

describe('undo history stores each image once', () => {
  test('fifty edits of a map with a large image hold the image once, not fifty times', () => {
    const { api, map } = harness();
    const img = photo('A');
    map.nodes.r.image = img;
    for (let i = 0; i < 60; i++) { map.nodes.r.text = 'Root ' + i; api.pushHistory(); }
    assert.equal(api.history.length, 50);
    assert.ok(historyChars(api) < img.length, 'the entries together are smaller than one copy of the image');
    assert.equal(api.histImages.byKey.size, 1);
  });

  test('undo and redo bring back the image a node had at that point', () => {
    const { api, map } = harness();
    const a = photo('A'), b = photo('B');
    map.nodes.r.image = a; api.pushHistory();
    map.nodes.r.image = b; api.pushHistory();
    delete map.nodes.r.image; api.pushHistory();
    api.undo();
    assert.equal(api.map.nodes.r.image, b);
    api.undo();
    assert.equal(api.map.nodes.r.image, a);
    api.redo(); api.redo();
    assert.equal(api.map.nodes.r.image, undefined);
  });

  test('the live map is never handed the {$hi} form, and a small image stays inline', () => {
    const { api, map } = harness();
    map.nodes.r.image = photo('A');
    map.nodes.r.text = 'x';
    map.nodes.s = { id: 's', text: 'small', parent: 'r', image: 'data:image/png;base64,iVBORw0KGgo=' };
    api.pushHistory();
    assert.equal(typeof map.nodes.r.image, 'string', 'snapshotting does not touch the map itself');
    assert.match(api.history[0], /iVBORw0KGgo=/);
    map.nodes.r.text = 'y'; api.pushHistory();
    api.undo();
    assert.equal(typeof api.map.nodes.r.image, 'string');
    assert.equal(api.map.nodes.s.image, 'data:image/png;base64,iVBORw0KGgo=');
  });

  test('an unchanged map with an image is still deduplicated', () => {
    const { api, map } = harness();
    map.nodes.r.image = photo('A');
    api.pushHistory(); api.pushHistory();
    assert.equal(api.history.length, 1);
  });

  test('images no entry names any more are let go once the pool has grown', () => {
    const { api, map } = harness();
    // Each image ~1M chars; replace it many times and edit past the 50-entry window.
    for (let i = 0; i < 12; i++) { map.nodes.r.image = photo(String.fromCharCode(65 + i), 1000000); api.pushHistory(); }
    for (let i = 0; i < 60; i++) { map.nodes.r.text = 't' + i; api.pushHistory(); }
    assert.ok(api.histImages.byKey.size < 12, 'old images were dropped: ' + api.histImages.byKey.size);
    // Every entry still in the history restores with its image.
    for (let i = 0; i < api.history.length - 1; i++) {
      api.undo();
      assert.equal(typeof api.map.nodes.r.image, 'string', 'entry lost its image after ' + (i + 1) + ' undos');
    }
  });
});
