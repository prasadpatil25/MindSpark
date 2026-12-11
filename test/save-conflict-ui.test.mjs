// scheduleSave() retries a failed cloud save once, on the assumption that the
// failure was the network. A CONFLICT - the map was changed elsewhere - is not
// that: retrying would overwrite the other person's work four seconds later.
// So a conflict must be told apart, reported in its own words, and not retried.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction, extractConst } from './helpers/load-app-fns.mjs';

function harness({ saveImpl, mode = 'cloud', lastBackupOk }) {
  const el = { savePill: { classList: { add() {}, remove() {} } }, saveText: { textContent: '' } };
  const $ = sel => ({ '#savePill': el.savePill, '#saveText': el.saveText })[sel];
  const timers = [];
  const setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const clearTimeout = () => {};
  const toasts = [];
  const saves = [];
  const Store = { save: async m => { saves.push(m); return saveImpl(m); }, lastBackupOk };
  const map = { id: 'm1' };
  const api = new Function('$', 'setTimeout', 'clearTimeout', 'toast', 'Store', 'MODE', 'forgeName', 'READONLY',
    `let map = arguments[8]; let saveTimer = null; let _pendingSaveMap = null; let scheduleCloudSave = () => {};
     let _cloudSaveTimer = 0;
     const _saveRuns = new WeakMap(); let _savesInFlight = 0;
     const _saveFailed = new Set(); const SAVE_RETRY_MS = ${JSON.stringify(extractConst('SAVE_RETRY_MS'))};
     const _deletedHere = new Map(); const _parkedSaves = new Set(); const _saveFlights = new Map();
     ${extractFunction('_runSave')}
     ${extractFunction('scheduleSave')}
     ${extractFunction('hasUnsavedWork')}
     ${extractFunction('retryFailedSavesNow')}
     ${extractFunction('holdPendingSaves')}
     ${extractFunction('dropPendingSaves')}
     return { scheduleSave, hasUnsavedWork, retryFailedSavesNow, dropPendingSaves };`)($, setTimeout, clearTimeout, m => toasts.push(m), Store, mode, () => 'GitLab', false, map);
  return { run: api.scheduleSave, api, timers, toasts, saves, el, map };
}

// Drain the fake timers: run whatever is queued, including timers queued by timers.
async function flush(timers) {
  while (timers.length) { const t = timers.shift(); await t.fn(); }
}

describe('scheduleSave and conflicts', () => {
  test('a network failure is retried once and reported as a sync hiccup', async () => {
    let n = 0;
    const h = harness({ saveImpl: async () => { if (++n === 1) throw new Error('HTTP 502'); } });
    h.run(); await flush(h.timers);
    assert.equal(h.saves.length, 2, 'one retry');
    assert.match(h.toasts[0], /saved on this device and will retry/);
    assert.equal(h.el.saveText.textContent, 'Saved');
  });

  // An edit made while a save of the same map is still on the wire used to start a
  // second, overlapping save - on GitLab it carried a stale lock and came back as a
  // false "changed elsewhere". It now waits for the first and runs once after it.
  test('an edit during a save waits for it, then saves once more', async () => {
    let release, n = 0;
    const h = harness({ saveImpl: () => { n++; if (n === 1) return new Promise(r => { release = r; }); } });
    h.run();
    const first = h.timers.shift().fn();          // save #1 starts and stays on the wire
    h.run();                                       // an edit lands meanwhile
    await h.timers.shift().fn();                   // its timer fires: it must queue, not overlap
    assert.equal(h.saves.length, 1, 'no second request while the first is in flight');
    release(); await first;
    assert.equal(h.saves.length, 2, 'the queued save runs once the first has landed');
    assert.equal(h.el.saveText.textContent, 'Saved');
  });

  test('a conflict is reported in its own words and NOT retried', async () => {
    const h = harness({ saveImpl: async () => { const e = new Error('This map was changed elsewhere - reload it to see those changes, or keep editing and your next save will overwrite them.'); e.conflict = true; throw e; } });
    h.run(); await flush(h.timers);
    assert.equal(h.saves.length, 1, 'a retry would overwrite the other person\'s save');
    assert.equal(h.toasts.length, 1);
    assert.match(h.toasts[0], /changed elsewhere/);
    assert.equal(h.el.saveText.textContent, 'Conflict');
  });
});

// A save that failed its one retry used to end at "Save failed" with nothing
// holding the edit: hasUnsavedWork() read false, so closing the tab lost it
// without the browser's prompt. A failure now stays counted as unsaved until a
// save succeeds, and network failures keep retrying with a back-off.
describe('a failed save is never forgotten', () => {
  const down = () => { throw new Error('Failed to fetch'); };

  test('network failures keep retrying with a growing delay and hold the page', async () => {
    const h = harness({ saveImpl: down, mode: 'server' });
    h.run();
    await h.timers.shift().fn();                         // the debounced save
    const delays = [];
    for (let i = 0; i < 6; i++) { const t = h.timers.shift(); delays.push(t.ms); await t.fn(); }
    assert.deepEqual(delays, [4000, 8000, 15000, 30000, 60000, 60000]);
    assert.equal(h.timers.length, 1, 'still retrying');
    assert.equal(h.el.saveText.textContent, 'Not saved - retrying');
    assert.equal(h.api.hasUnsavedWork(), true, 'closing the tab must prompt');
    assert.equal(h.toasts.length, 1, 'said once, not on every retry');
    assert.match(h.toasts[0], /Couldn’t reach the server/);
  });

  test('the first success clears it', async () => {
    let n = 0;
    const h = harness({ saveImpl: () => { if (++n <= 3) down(); } });
    h.run(); await flush(h.timers);
    assert.equal(h.saves.length, 4);
    assert.equal(h.el.saveText.textContent, 'Saved');
    assert.equal(h.api.hasUnsavedWork(), false);
  });

  test('edits made while offline do not repeat the toast, and replace the queued retry', async () => {
    const h = harness({ saveImpl: down });
    h.run(); await h.timers.shift().fn();
    h.run(); await h.timers.find(t => t.ms === 1500).fn();   // another edit's debounced save
    assert.equal(h.toasts.length, 1);
    assert.equal(h.el.saveText.textContent, 'Not saved - retrying');
  });

  test('going back online retries at once', async () => {
    const h = harness({ saveImpl: down });
    h.run(); await h.timers.shift().fn();
    assert.equal(h.saves.length, 1);
    h.api.retryFailedSavesNow();
    await new Promise(r => setImmediate(r));
    assert.equal(h.saves.length, 2);
  });

  test('a conflict is not retried but still counts as unsaved', async () => {
    const h = harness({ saveImpl: () => { const e = new Error('changed elsewhere'); e.conflict = true; throw e; } });
    h.run(); await flush(h.timers);
    assert.equal(h.api.hasUnsavedWork(), true);
  });

  test('a map too large for the server is not retried, is said plainly, and is held', async () => {
    const h = harness({ saveImpl: () => { const e = new Error('This map is 9.0 MB, more than this server accepts'); e.tooLarge = true; throw e; }, mode: 'server' });
    h.run(); await flush(h.timers);
    assert.equal(h.saves.length, 1, 'the same bytes would be refused again');
    assert.equal(h.el.saveText.textContent, 'Too large to save');
    assert.match(h.toasts[0], /more than this server accepts/);
    assert.equal(h.api.hasUnsavedWork(), true);
  });

  test('cloud mode only claims a local copy when one was written', async () => {
    const h = harness({ saveImpl: down, lastBackupOk: false });
    h.run(); await h.timers.shift().fn();
    assert.doesNotMatch(h.toasts[0], /saved on this device/);
    assert.match(h.toasts[0], /keep this tab open/);
  });

  test('deleting a map drops its queued retry so it is not recreated', async () => {
    const h = harness({ saveImpl: down });
    h.run(); await h.timers.shift().fn();
    h.api.dropPendingSaves('m1');
    assert.equal(h.api.hasUnsavedWork(), false);
  });
});
