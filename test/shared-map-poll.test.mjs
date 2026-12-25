// A shared map open in a tab polled the room every 5 s, around the clock: about
// 17,000 requests a day per tab against the Workers free tier's 100,000, each
// one reading the whole map from storage and sending it down again. Two fixes,
// both pinned here:
//  - the room keeps a revision, bumped on every write, and answers
//    GET ?since=<rev> with an empty 204 while nothing has changed;
//  - the client polls less often while nothing changes (5 s growing to 30 s)
//    and goes back to 5 s on any change.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { handleCollabHttp, storeSnapshot, storeSnapshotPart } from '../worker/collab-http.js';
import { loadFns, extractConst } from './helpers/load-app-fns.mjs';

function room(entries = {}) {
  const mem = new Map(Object.entries(entries));
  let snapshotReads = 0;
  return {
    mem, get reads() { return snapshotReads; },
    get: async k => { if (k === 'snapshot') snapshotReads++; return mem.has(k) ? structuredClone(mem.get(k)) : undefined; },
    put: async (k, v) => { mem.set(k, structuredClone(v)); },
    delete: async k => mem.delete(k),
  };
}
const req = (method, qs = '', body) => new Request('https://w.test/api/collab/room1' + qs,
  { method, headers: { 'X-Edit-Token': 'tok' }, body: body && JSON.stringify(body) });

describe('the room answers "unchanged" without the map', () => {
  test('GET names the revision; ?since= that revision is a 204 that never reads the map', async () => {
    const s = room({ snapshot: { title: 'A', nodes: {} }, editToken: 'tok' });
    const first = await handleCollabHttp(s, {}, req('GET'));
    assert.equal(first.status, 200);
    const rev = first.headers['X-Map-Rev'];
    assert.equal(rev, '0', 'a room written before revisions starts at 0');
    const reads = s.reads;
    const again = await handleCollabHttp(s, {}, req('GET', '?since=' + rev));
    assert.equal(again.status, 204);
    assert.equal(again.body, null);
    assert.equal(s.reads, reads, 'the snapshot was not read');
  });

  test('every kind of write moves the revision, so the next poll gets the map', async () => {
    const s = room({ snapshot: { title: 'A', nodes: {} }, editToken: 'tok' });
    const patched = await handleCollabHttp(s, {}, req('PATCH', '', { ops: [{ t: 'meta', k: 'title', v: 'B' }] }));
    assert.equal(patched.headers['X-Map-Rev'], '1', 'PATCH says which revision its merged map is');
    const stale = await handleCollabHttp(s, {}, req('GET', '?since=0'));
    assert.equal(stale.status, 200);
    assert.equal(stale.body.title, 'B');
    const put = await handleCollabHttp(s, {}, req('PUT', '', { title: 'C', nodes: {} }));
    assert.equal(put.headers['X-Map-Rev'], '2');
    await storeSnapshot(s, { title: 'D', nodes: {} });          // a live session storing its snapshot
    assert.equal((await handleCollabHttp(s, {}, req('GET', '?since=2'))).body.title, 'D');
  });

  test('a stranger polling ?since= is still refused, and a garbage since gets the map', async () => {
    const s = room({ snapshot: { title: 'A' }, acl: { ownerId: 'o', members: {}, linkAccess: 'none' } });
    assert.equal((await handleCollabHttp(s, {}, req('GET', '?since=0'))).status, 401);
    const open = room({ snapshot: { title: 'A' } });
    assert.equal((await handleCollabHttp(open, {}, req('GET', '?since=abc'))).status, 200);
    assert.equal((await handleCollabHttp(open, {}, req('GET', '?since='))).status, 200);
  });
});

// A live session and a published link share the room. The session stores a large
// map in parts, and viewers were sent the parts record as if it were the map.
describe('a map a live session stored in parts, read over HTTP', () => {
  const big = { title: 'Big', rootId: 'a', nodes: { a: { id: 'a', text: 'root' } } };
  async function inParts() {
    const s = room({ editToken: 'tok' });
    const text = JSON.stringify({ t: 'snapshot', map: big }), h = text.length >> 1;
    await storeSnapshotPart(s, 'p', { t: 'part', k: 'snapshot', id: 'z', i: 0, n: 2, d: text.slice(0, h) });
    assert.equal(await storeSnapshotPart(s, 'p', { t: 'part', k: 'snapshot', id: 'z', i: 1, n: 2, d: text.slice(h) }), true);
    return s;
  }
  const parts = s => [...s.mem.keys()].filter(k => k.startsWith('snapPart:'));

  test('GET answers with the map', async () => {
    assert.deepEqual((await handleCollabHttp(await inParts(), {}, req('GET'))).body, big);
  });
  test('PATCH edits that map, and the parts it replaces go', async () => {
    const s = await inParts();
    const r = await handleCollabHttp(s, {}, req('PATCH', '', { ops: [{ t: 'node', id: 'b', n: { id: 'b', parent: 'a' } }] }));
    assert.deepEqual(Object.keys(r.body.map.nodes), ['a', 'b']);
    assert.deepEqual(s.mem.get('snapshot'), r.body.map);
    assert.deepEqual(parts(s), []);
  });
  test('PUT replaces it and leaves no parts behind', async () => {
    const s = await inParts();
    assert.equal((await handleCollabHttp(s, {}, req('PUT', '', { title: 'C', nodes: {} }))).status, 200);
    assert.deepEqual(parts(s), []);
  });
  test('a part that is missing is an error, never an empty map to write over', async () => {
    const s = await inParts();
    s.mem.delete(parts(s)[1]);
    const before = structuredClone(s.mem.get('snapshot'));
    await assert.rejects(handleCollabHttp(s, {}, req('PATCH', '', { ops: [{ t: 'node', id: 'b', n: { id: 'b' } }] })));
    assert.deepEqual(s.mem.get('snapshot'), before);
  });
  test('nobody can write a parts record over HTTP', async () => {
    const s = room({ editToken: 'tok', snapshot: big });
    assert.equal((await handleCollabHttp(s, {}, req('PUT', '', { __parts: 3, id: 'x' }))).status, 400);
    await handleCollabHttp(s, {}, req('PATCH', '', { ops: [{ t: 'meta', k: '__parts', v: 3 }] }));
    assert.deepEqual(s.mem.get('snapshot'), big);
  });
});

describe('the client polls less while nothing changes', () => {
  function client({ answers }) {
    const timers = [];
    const calls = [];
    const doc = { hidden: false, addEventListener() {} };
    const map = { _cloudView: 'room1', nodes: {} };
    const ctx = loadFns(['startCloudPoll', 'stopCloudPoll', '_cloudPollArm', '_cloudPollTick', 'nudgeCloudPoll', '_noteCloudRev', 'cloudPollOnce'], {
      CLOUD_POLL_MIN: extractConst('CLOUD_POLL_MIN'), CLOUD_POLL_MAX: extractConst('CLOUD_POLL_MAX'),
      _cloudPollTimer: 0, _cloudPollId: null, _cloudPollWait: 0, _cloudPollRev: null, _cloudPollSig: JSON.stringify({ v: 0 }),
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
      document: doc, map, sharedApiUrl: id => 'https://w.test/api/collab/' + id,
      _collabFetch: async url => { calls.push(url); const a = answers.shift() || { status: 204 };
        return { status: a.status, ok: a.status < 300, headers: { get: k => (k === 'X-Map-Rev' ? a.rev ?? null : null) }, json: async () => a.body }; },
      adoptCloudMerged: () => {}, cloudDiff: () => [], _shareePayload: m => m, _cloneObj: o => o,
    });
    const run = async () => { const t = timers.at(-1); await t.fn(); return timers.at(-1).ms; };
    return { ctx, timers, calls, run };
  }

  test('the wait grows from 5 s to 30 s while answers say unchanged, and resets on a change', async () => {
    const { ctx, timers, run } = client({ answers: [
      { status: 200, rev: '3', body: { v: 0 } },                    // same as what we hold
      { status: 204 }, { status: 204 }, { status: 204 }, { status: 204 }, { status: 204 }, { status: 204 },
      { status: 200, rev: '4', body: { v: 1 } },                    // someone edited
    ] });
    ctx.startCloudPoll('room1');
    assert.equal(timers.at(-1).ms, 5000);
    const waits = [];
    for (let i = 0; i < 8; i++) waits.push(await run());
    assert.deepEqual(waits.slice(0, 7), [7500, 11250, 16875, 25313, 30000, 30000, 30000]);
    assert.equal(waits[7], 5000, 'back to the quick rate after a change');
  });

  test('once the room has named a revision, polls ask ?since= it', async () => {
    const { ctx, calls, run } = client({ answers: [{ status: 200, rev: '7', body: { v: 0 } }, { status: 204 }] });
    ctx.startCloudPoll('room1');
    await run(); await run();
    assert.deepEqual(calls, ['https://w.test/api/collab/room1', 'https://w.test/api/collab/room1?since=7']);
  });

  test('a worker that names no revision is polled as before, whole map each time', async () => {
    const { ctx, calls, run } = client({ answers: [{ status: 200, body: { v: 0 } }, { status: 200, body: { v: 0 } }] });
    ctx.startCloudPoll('room1');
    await run(); await run();
    assert.deepEqual(calls, ['https://w.test/api/collab/room1', 'https://w.test/api/collab/room1']);
  });

  test('stopping cancels the next poll', async () => {
    const { ctx, timers, run } = client({ answers: [{ status: 204 }] });
    ctx.startCloudPoll('room1');
    const t = timers.at(-1);
    ctx.stopCloudPoll();
    await t.fn();
    assert.equal(timers.at(-1), t, 'nothing re-armed after stop');
  });
});
