// A room without an access list lets any live-session socket write, and a view
// link carries the room id. A client that only uses the HTTP API (the MindSpark
// plugin for ChatGPT) can therefore ask for a room with no socket, so that its
// view links cannot be used to overwrite the map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleCollabHttp, socketAllowed } from '../worker/collab-http.js';

const MAP = { title: 'T', rootId: 'a', nodes: { a: { id: 'a', text: 'T', parent: null } } };
function storage() {
  const m = new Map();
  return { get: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async k => m.delete(k) };
}
const put = (s, token, extra = {}) => handleCollabHttp(s, {}, new Request('https://maps.example.org/api/collab/r', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Edit-Token': token, ...extra }, body: JSON.stringify(MAP),
}));
const OFF = { 'X-Room-Socket': 'off' };

test('a room made with X-Room-Socket: off refuses every socket, and keeps its HTTP API', async () => {
  const s = storage();
  assert.equal((await put(s, 'e1', OFF)).status, 200);
  assert.equal(await socketAllowed(s, null, 'read'), false);
  assert.equal(await socketAllowed(s, null, 'write'), false);
  assert.equal(await socketAllowed(s, { sub: 'owner', login: 'ada' }, 'write'), false);
  assert.equal((await put(s, 'e1')).status, 200, 'later writes need not repeat the header');
  assert.equal(await socketAllowed(s, null, 'write'), false);
  assert.ok((await put(s, 'wrong')).status >= 400, 'the edit token still decides who writes');
});
test('only the first write can ask: an existing room keeps its socket', async () => {
  const s = storage();
  await put(s, 'e1');
  await put(s, 'e1', OFF);
  assert.equal(await socketAllowed(s, null, 'write'), true);
});
