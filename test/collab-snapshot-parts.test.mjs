// The live-session room keeps its latest snapshot for late joiners. A
// SQLite-backed Durable Object refuses a stored value over 8 MB, so a map with
// a few attached images was never stored and a joiner opened an old or empty
// map. Large snapshots now arrive in parts, each stored under its own key, and
// are replayed to a joiner one part at a time.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isValidPart, storeSnapshot, storeSnapshotPart, dropSnapshotUpload, readSnapshot, readSnapshotPart, MAX_SNAPSHOT_PARTS }
  from '../worker/collab-http.js';

function fakeStorage() {
  const m = new Map();
  return {
    m,
    get: async k => (m.has(k) ? structuredClone(m.get(k)) : undefined),
    put: async (k, v) => { m.set(k, structuredClone(v)); },
    delete: async k => m.delete(k),
    keys: () => [...m.keys()].filter(k => k !== 'snapRev').sort(),   // the revision counter is tested in shared-map-poll
  };
}
const part = (id, i, n, d) => ({ t: 'part', k: 'snapshot', id, i, n, d });
async function replay(s) {
  const head = await readSnapshot(s);
  if (head.snapshot) return head.snapshot;
  let text = '';
  for (let i = 0; i < head.n; i++) text += (await readSnapshotPart(s, head.id, i, head.n)).d;
  return head.n ? JSON.parse(text).map : null;
}
const wire = (map, n) => {
  const s = JSON.stringify({ t: 'snapshot', map });
  const size = Math.ceil(s.length / n);
  return Array.from({ length: n }, (_, i) => s.slice(i * size, (i + 1) * size));
};

describe('isValidPart', () => {
  test('accepts a well-formed part and refuses the rest', () => {
    assert.equal(isValidPart(part('a-1', 0, 2, 'x')), true);
    assert.equal(isValidPart({ ...part('a-1', 0, 2, 'x'), k: 'op' }), true);
    for (const bad of [
      { ...part('a-1', 0, 2, 'x'), k: 'welcome' }, part('a/1', 0, 2, 'x'), part('a-1', 2, 2, 'x'),
      part('a-1', 0, 0, 'x'), part('a-1', 0, MAX_SNAPSHOT_PARTS + 1, 'x'), part('a-1', 0, 2, 5), part('a-1', 0.5, 2, 'x'),
    ]) assert.equal(isValidPart(bad), false, JSON.stringify(bad));
  });
});

describe('a snapshot in parts', () => {
  test('is stored when the last part arrives, in any order, and replays whole', async () => {
    const s = fakeStorage();
    const map = { title: 'Big', nodes: { r: { id: 'r', img: 'A'.repeat(5000) } } };
    const ds = wire(map, 3);
    assert.equal(await storeSnapshotPart(s, 'p1', part('u-1', 2, 3, ds[2])), false);
    assert.equal(await storeSnapshotPart(s, 'p1', part('u-1', 0, 3, ds[0])), false);
    assert.equal(await replay(s), null, 'nothing half-stored is offered to a joiner');
    assert.equal(await storeSnapshotPart(s, 'p1', part('u-1', 1, 3, ds[1])), true);
    assert.deepEqual(await replay(s), map);
    assert.ok(!s.keys().some(k => k.startsWith('snapUp:')), 'no upload record left');
  });

  test('two peers uploading at once do not cancel each other', async () => {
    const s = fakeStorage();
    const a = wire({ title: 'A' }, 2), b = wire({ title: 'B' }, 2);
    await storeSnapshotPart(s, 'pa', part('x', 0, 2, a[0]));
    await storeSnapshotPart(s, 'pb', part('x', 0, 2, b[0]));
    await storeSnapshotPart(s, 'pa', part('x', 1, 2, a[1]));
    assert.equal((await replay(s)).title, 'A');
    await storeSnapshotPart(s, 'pb', part('x', 1, 2, b[1]));
    assert.equal((await replay(s)).title, 'B');
  });

  test('a newer snapshot takes the older one\'s parts with it', async () => {
    const s = fakeStorage();
    for (const [id, title] of [['one', 'First'], ['two', 'Second']]) {
      const d = wire({ title }, 2);
      await storeSnapshotPart(s, 'p1', part(id, 0, 2, d[0]));
      await storeSnapshotPart(s, 'p1', part(id, 1, 2, d[1]));
    }
    assert.deepEqual(s.keys().filter(k => k.startsWith('snapPart:')), ['snapPart:p1.two:0', 'snapPart:p1.two:1']);
    await storeSnapshot(s, { title: 'Small' });
    assert.deepEqual(s.keys(), ['snapshot'], 'a whole snapshot replaces the parts');
    assert.equal((await replay(s)).title, 'Small');
  });

  test('an upload the sender abandons is cleaned up', async () => {
    const s = fakeStorage();
    await storeSnapshotPart(s, 'p1', part('gone', 0, 3, 'x'));
    await storeSnapshotPart(s, 'p1', part('next', 0, 2, 'y'));      // the same sender starts over
    assert.ok(!s.keys().includes('snapPart:p1.gone:0'));
    await dropSnapshotUpload(s, 'p1');                               // and then leaves
    assert.deepEqual(s.keys(), []);
  });

  test('a whole snapshot shaped like the parts record is refused', async () => {
    const s = fakeStorage();
    assert.equal(await storeSnapshot(s, { __parts: 3, id: 'someone.else' }), false);
    assert.equal(await storeSnapshot(s, [1, 2]), false);
    assert.deepEqual(s.keys(), []);
  });

  test('a corrupt parts record offers nothing rather than reading without bound', async () => {
    const s = fakeStorage();
    await s.put('snapshot', { __parts: 1e9, id: 'x' });
    assert.deepEqual(await readSnapshot(s), { snapshot: null, n: 0, id: null });
  });
});
