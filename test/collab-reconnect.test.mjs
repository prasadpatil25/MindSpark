// Live collaboration had three ways to fail quietly:
//  - a dropped socket ended the session for good. The pill vanished, every
//    later edit stayed local, and a guest's edits (an unsaved map) were lost;
//  - the heartbeat and peer-reaper intervals outlived the socket;
//  - the room stores its latest snapshot in one Durable Object value, which is
//    refused over 8 MB, so a map with a few attached images was never stored
//    and anyone joining late opened an old or empty map.
// A dropped socket is now reopened with back-off, what both sides did while
// apart is merged, and a message too large for one value goes in parts.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadFns, loadConst, extractConst } from './helpers/load-app-fns.mjs';

const COLLAB_PART_CHARS = extractConst('COLLAB_PART_CHARS');
const COLLAB_MAX_PARTS = extractConst('COLLAB_MAX_PARTS');
const COLLAB_CONFIG_KEYS = extractConst('COLLAB_CONFIG_KEYS');
const COLLAB_META_KEYS = extractConst('COLLAB_META_KEYS');
const SAFE_ID_RE = extractConst('SAFE_ID_RE');

const H = loadFns(
  ['collabSnap', 'collabDiff', 'collabReconcile', 'collabSplit', 'collabAssemble', 'collabPruneParts', 'applyCollabOps', 'repairTree'],
  { COLLAB_PART_CHARS, COLLAB_MAX_PARTS, COLLAB_CONFIG_KEYS, COLLAB_META_KEYS, SAFE_ID_RE,
    sanitizeNodeFields: n => ({ ...n }), safeColor: c => (typeof c === 'string' ? c : null) });

const mapOf = texts => ({
  id: 'm1', title: 'T', color: '#e0613a', rootId: 'r', layout: 'balanced', links: [], vars: {},
  nodes: Object.fromEntries([['r', { id: 'r', text: 'Root', parent: null }],
    ...Object.entries(texts).map(([id, text]) => [id, { id, text, parent: 'r' }])]),
});

describe('large messages go in parts', () => {
  test('a message splits into parts under the limit and joins back exactly', () => {
    // An astral character straddling a boundary must come back whole.
    const s = 'a'.repeat(COLLAB_PART_CHARS - 1) + '\u{1F600}' + 'b'.repeat(COLLAB_PART_CHARS + 5);
    const parts = H.collabSplit(s, 'op', 'x-1');
    assert.equal(parts.length, 3);
    for (const p of parts) assert.ok(p.d.length <= COLLAB_PART_CHARS);
    const buf = new Map();
    const wire = parts.map(p => JSON.parse(JSON.stringify({ ...p, from: 'peer1' })));
    let whole = null;
    for (const p of [wire[2], wire[0], wire[1]]) whole = H.collabAssemble(buf, p, 0) ?? whole;   // any order
    assert.equal(whole, s);
    assert.equal(buf.size, 0, 'nothing left behind');
  });

  test('two senders using the same part id never mix', () => {
    const a = H.collabSplit('A'.repeat(COLLAB_PART_CHARS + 1), 'op', 'same');
    const b = H.collabSplit('B'.repeat(COLLAB_PART_CHARS + 1), 'op', 'same');
    const buf = new Map();
    assert.equal(H.collabAssemble(buf, { ...a[0], from: 'p1' }, 0), null);
    assert.equal(H.collabAssemble(buf, { ...b[0], from: 'p2' }, 0), null);
    assert.match(H.collabAssemble(buf, { ...a[1], from: 'p1' }, 0), /^A+$/);
    assert.match(H.collabAssemble(buf, { ...b[1], from: 'p2' }, 0), /^B+$/);
  });

  test('malformed parts are ignored, and an unfinished message is let go', () => {
    const buf = new Map();
    for (const bad of [{ id: 'x', i: 0, n: 0, d: '' }, { id: 'x', i: 2, n: 2, d: '' }, { id: 'x', i: 0, n: COLLAB_MAX_PARTS + 1, d: '' }, { id: 1, i: 0, n: 1, d: '' }])
      assert.equal(H.collabAssemble(buf, bad, 0), null);
    assert.equal(buf.size, 0);
    H.collabAssemble(buf, { id: 'y', i: 0, n: 2, d: 'half' }, 0);
    H.collabPruneParts(buf, 30000, 60000);
    assert.equal(buf.size, 1);
    H.collabPruneParts(buf, 61000, 60000);
    assert.equal(buf.size, 0);
  });

  test('a message beyond any sensible size is refused rather than split without end', () => {
    assert.deepEqual(H.collabSplit({ length: COLLAB_PART_CHARS * COLLAB_MAX_PARTS + 1 }, 'op', 'x'), []);
  });
});

describe('after a drop, both sides\' edits survive', () => {
  test('peers\' changes are taken, ours are kept, and ours win on the same node', () => {
    const base = H.collabSnap(mapOf({ a: 'A0', b: 'B0', d: 'D0' }));
    const theirs = H.collabSnap(mapOf({ a: 'A-theirs', b: 'B-theirs', d: 'D0', e: 'E-new' }));
    const mineMap = mapOf({ a: 'A-mine', b: 'B0', c: 'C-new' });      // d deleted, c added here
    const { remote, local } = H.collabReconcile(base, theirs, H.collabSnap(mineMap));
    H.applyCollabOps(mineMap, remote.concat(local));
    const t = id => mineMap.nodes[id] && mineMap.nodes[id].text;
    assert.equal(t('a'), 'A-mine');
    assert.equal(t('b'), 'B-theirs');
    assert.equal(t('c'), 'C-new');
    assert.equal(t('e'), 'E-new');
    assert.equal(t('d'), undefined);
    assert.deepEqual(local.map(o => o.id).sort(), ['a', 'c', 'd']);
  });

  test('a room with no snapshot yields only our own changes', () => {
    const base = H.collabSnap(mapOf({ a: 'A0' }));
    const { remote, local } = H.collabReconcile(base, null, H.collabSnap(mapOf({ a: 'A1' })));
    assert.deepEqual(remote, []);
    assert.equal(local.length, 1);
  });

  test('every layout and look setting is an accepted meta key', () => {
    for (const k of COLLAB_CONFIG_KEYS) assert.ok(COLLAB_META_KEYS.has(k), k);
  });

  test('layout and look settings travel with the session, and can be put back to default', () => {
    const a = mapOf({}), b = { ...mapOf({}), layoutParams: { gap: 40 }, themeConfig: { dark: { accent: '#f00' } } };
    const ops = H.collabDiff(H.collabSnap(a), H.collabSnap(b));
    assert.deepEqual(ops.filter(o => o.t === 'meta').map(o => o.k).sort(), ['layoutParams', 'themeConfig']);
    const guest = mapOf({});
    H.applyCollabOps(guest, ops);
    assert.deepEqual(guest.layoutParams, { gap: 40 });
    H.applyCollabOps(guest, H.collabDiff(H.collabSnap(b), H.collabSnap(a)));
    assert.equal('layoutParams' in guest, false);
  });
});

// ---- the Collab module itself, against a fake socket and hand-run timers ----
function harness() {
  let now = 0, nextId = 1;
  const timers = new Map();
  const add = (fn, ms, every) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every }); return id; };
  const clear = id => { timers.delete(id); };
  const advance = async ms => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every) t.at += t.every; else timers.delete(id);
      t.fn();
      await settle();
    }
    now = end;
  };
  const settle = () => new Promise(r => setImmediate(r));

  const sockets = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(s) { this.sent.push(s); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose && this.onclose(); }
    open() { this.readyState = 1; this.onopen && this.onopen(); }
    recv(o) { this.onmessage && this.onmessage({ data: JSON.stringify(o) }); }
    drop() { this.readyState = 3; this.onclose && this.onclose(); }
    msgs() { return this.sent.map(s => JSON.parse(s)); }
  }

  const el = () => ({
    style: {}, children: [], textContent: '', innerHTML: '', className: '', id: '', value: '',
    appendChild(c) { this.children.push(c); return c; }, remove() {}, setAttribute() {}, addEventListener() {},
    querySelector(sel) { this._q ||= {}; return (this._q[sel] ||= el()); },
  });
  const body = el();
  const listeners = {};
  const toasts = [];
  const map = { ...mapOf({}), id: 'room1', _ephemeral: true };
  const title = el();
  const deps = {
    map, sel: null, READONLY: false, view: { x: 0, y: 0, k: 1 }, stage: el(),
    WebSocket: FakeSocket,
    document: { body, createElement: el },
    window: { addEventListener: (t, f) => { listeners[t] = f; } },
    location: { origin: 'https://app.example', pathname: '/' },
    navigator: { clipboard: { writeText() {} } },
    sessionStorage: { setItem() {} },
    Session: { jwt: null },
    setTimeout: (f, ms) => add(f, ms || 0, 0), clearTimeout: clear,
    setInterval: (f, ms) => add(f, ms, ms), clearInterval: clear,
    requestAnimationFrame: () => 0,
    collabBase: () => 'https://collab.example', ensureCollabIdentity: async () => {},
    toast: m => toasts.push(m), $: () => title,
    sanitizeMapData: m => m, autoLayout() {}, render() {}, fit() {}, pushHistory() {}, scheduleSave() {},
    _stagePoint: (x, y) => ({ x, y }), _shareePayload: m => m,
    collabSnap: H.collabSnap, collabDiff: H.collabDiff, collabReconcile: H.collabReconcile,
    collabSplit: H.collabSplit, collabAssemble: H.collabAssemble, collabPruneParts: H.collabPruneParts,
    applyCollabOps: H.applyCollabOps, COLLAB_PART_CHARS, COLLAB_CONFIG_KEYS,
  };
  const Collab = loadConst('Collab', deps);
  const pill = () => body.children.find(c => c.id === 'collabPill');
  const intervals = () => [...timers.values()].filter(t => t.every).length;
  return { Collab, map, sockets, advance, settle, toasts, listeners, pill, intervals };
}

async function joined(h, snapshot = mapOf({ a: 'A0', b: 'B0' })) {
  h.Collab.join('room1');
  await h.settle();
  const ws = h.sockets.at(-1);
  ws.open();
  ws.recv({ t: 'welcome', id: 'me1', color: '#123', snapshot, peers: [] });
  return ws;
}

describe('a live session survives a dropped connection', () => {
  test('the socket is reopened with back-off, and its timers do not pile up', async () => {
    const h = harness();
    const ws = await joined(h);
    assert.equal(h.intervals(), 2, 'heartbeat and reaper');
    ws.drop();
    assert.equal(h.intervals(), 0, 'cleared with the socket');
    assert.equal(h.pill().querySelector('.cp-txt').textContent, 'Reconnecting…');
    assert.equal(h.Collab.isActive(), true, 'still in the session');
    await h.advance(999);
    assert.equal(h.sockets.length, 1, 'not before the back-off');
    await h.advance(1);
    assert.equal(h.sockets.length, 2);
    h.sockets[1].drop();                                   // that attempt failed too
    await h.advance(1999);
    assert.equal(h.sockets.length, 2, 'each failed attempt waits longer');
    await h.advance(1);
    assert.equal(h.sockets.length, 3);
    h.sockets[2].open();
    assert.equal(h.intervals(), 2, 'one heartbeat, not two');
    h.sockets[2].drop();                                   // a later drop starts the back-off over
    await h.advance(1000);
    assert.equal(h.sockets.length, 4);
  });

  test('coming back online retries at once', async () => {
    const h = harness();
    (await joined(h)).drop();
    h.listeners.online();
    await h.settle();
    assert.equal(h.sockets.length, 2);
  });

  test('leaving while reconnecting cancels the retry', async () => {
    const h = harness();
    (await joined(h)).drop();
    h.Collab.stop(false);
    await h.advance(120000);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.Collab.isActive(), false);
  });

  test('a connection that never opened is reported, not retried', async () => {
    const h = harness();
    h.Collab.join('room1');
    await h.settle();
    h.sockets[0].drop();
    await h.advance(120000);
    assert.equal(h.sockets.length, 1);
    assert.ok(h.toasts.includes('Could not connect to the live session'));
    assert.equal(h.Collab.isActive(), false);
  });

  test('edits made while away are merged with the room\'s and sent on reconnect', async () => {
    const h = harness();
    const ws = await joined(h);
    ws.drop();
    h.map.nodes.a.text = 'A-mine';                                       // edited offline
    h.map.nodes.c = { id: 'c', text: 'C-new', parent: 'r' };             // created offline
    h.Collab.onLocalChange();
    await h.advance(1000);
    const ws2 = h.sockets[1];
    ws2.open();
    ws2.recv({ t: 'welcome', id: 'me2', color: '#123', peers: [], snapshot: mapOf({ a: 'A-theirs', b: 'B-theirs' }) });
    assert.equal(h.map.nodes.a.text, 'A-mine', 'ours win on the node both edited');
    assert.equal(h.map.nodes.b.text, 'B-theirs', 'theirs arrive');
    assert.equal(h.map.nodes.c.text, 'C-new', 'nothing made offline is lost');
    const sent = ws2.msgs();
    const op = sent.find(m => m.t === 'op');
    assert.deepEqual(op.ops.map(o => o.id).sort(), ['a', 'c']);
    const snap = sent.find(m => m.t === 'snapshot');
    assert.equal(snap.map.nodes.b.text, 'B-theirs', 'the room\'s copy now holds both sides');
  });
});

describe('the Collab module sends and takes large messages in parts', () => {
  test('a large edit goes out in parts', async () => {
    const h = harness();
    const ws = await joined(h);
    h.map.nodes.a.img = 'data:image/png;base64,' + 'A'.repeat(COLLAB_PART_CHARS + 10);
    h.Collab.onLocalChange();
    await h.advance(60);
    const parts = ws.msgs().filter(m => m.t === 'part');
    assert.equal(parts.length, 2);
    assert.ok(parts.every(p => p.k === 'op' && p.n === 2));
    assert.ok(ws.sent.every(s => s.length < COLLAB_PART_CHARS + 200));
    const op = JSON.parse(parts.map(p => p.d).join(''));
    assert.equal(op.ops[0].n.img.length, h.map.nodes.a.img.length);
  });

  test('a peer\'s parts are put back together and applied', async () => {
    const h = harness();
    const ws = await joined(h);
    const big = 'x'.repeat(COLLAB_PART_CHARS + 3);
    const msg = JSON.stringify({ t: 'op', ops: [{ t: 'node', id: 'a', n: { id: 'a', text: big, parent: 'r' } }] });
    for (const p of H.collabSplit(msg, 'op', 'p-1')) ws.recv({ ...p, from: 'peer9' });
    assert.equal(h.map.nodes.a.text, big);
  });

  test('a late joiner gets a large room snapshot in parts', async () => {
    const h = harness();
    h.Collab.join('room1');
    await h.settle();
    const ws = h.sockets[0];
    ws.open();
    const room = mapOf({ a: 'y'.repeat(COLLAB_PART_CHARS) });
    const parts = H.collabSplit(JSON.stringify({ t: 'snapshot', map: room }), 'snapshot', 'room');
    ws.recv({ t: 'welcome', id: 'me1', color: '#123', snapshot: null, snapshotParts: parts.length, peers: [] });
    assert.equal(h.map.nodes.a, undefined, 'nothing until the last part');
    for (const p of parts) ws.recv(p);
    assert.equal(h.map.nodes.a.text.length, COLLAB_PART_CHARS);
  });

  test('a peer cannot assemble a welcome or a snapshot out of parts', async () => {
    const h = harness();
    const ws = await joined(h);
    for (const forged of [{ t: 'welcome', id: 'evil', color: '#000', snapshot: mapOf({ a: 'PWNED' }), peers: [] },
                          { t: 'snapshot', map: mapOf({ a: 'PWNED' }) }]) {
      const s = JSON.stringify(forged) + ' '.repeat(COLLAB_PART_CHARS);
      for (const p of H.collabSplit(s, 'op', 'f-1')) ws.recv({ ...p, from: 'peer9' });
    }
    assert.equal(h.map.nodes.a.text, 'A0');
  });
});

describe('the room stores and replays large snapshots', () => {
  test('the Durable Object stores parts and replays them to a joiner', () => {
    const src = readFileSync(new URL('../worker/collab-do.js', import.meta.url), 'utf8');
    assert.match(src, /snapshotParts: snap\.n/);
    assert.match(src, /readSnapshotPart\(this\.ctx\.storage, snap\.id, i, snap\.n\)/);
    assert.match(src, /m\.k === 'snapshot'\)\{ await this\._store\(\(\) => storeSnapshotPart\(this\.ctx\.storage, me\.id, m\)\)/);
    assert.match(src, /if \(!isValidPart\(m\) \|\| !\(await mayWrite\(\)\)\) return;/, 'parts are writes: a viewer\'s go nowhere');
    assert.match(src, /dropSnapshotUpload\(this\.ctx\.storage, me\.id\)/);
  });
});
