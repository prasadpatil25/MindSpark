// MindSpark - collab map HTTP API + ACL routing (no Cloudflare imports, testable).
// The Durable Object delegates here, passing a storage adapter ({get,put} async) and
// env. Returns { status, body }; the DO wraps it with CORS into a Response.
import { verifyJWT, authorizeRequest } from './auth-core.js';

async function identityOf(env, request){
  const secret = env && env.AUTH_SECRET; if(!secret) return null;
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/i); if(!m) return null;
  const p = await verifyJWT(m[1], secret); if(!p || p.sub == null) return null;
  return { sub: String(p.sub), login: p.login || '' };
}
async function authz(storage, env, request, need, allowClaim){
  const acl = await storage.get('acl');
  const editToken = await storage.get('editToken');
  const ident = await identityOf(env, request);
  const d = authorizeRequest({ acl, editToken, identity: ident, tokenHeader: request.headers.get('X-Edit-Token') || '', need, allowClaim });
  return { d, ident, acl, editToken };
}
// Establish ownership / claim a legacy token per the decision flags. Returns the live ACL.
async function applyClaims(storage, d, ident, acl, editToken, request){
  if(d.claim && ident && !acl){
    const provided = request.headers.get('X-Edit-Token') || '';
    const tok = editToken || provided || '';
    if(tok && !editToken) await storage.put('editToken', tok);
    const newAcl = { ownerId: ident.sub, ownerLogin: ident.login, members: {}, linkAccess: tok ? 'edit-auth' : 'none' };
    await storage.put('acl', newAcl);
    return newAcl;
  }
  if(d.claimToken){
    const provided = request.headers.get('X-Edit-Token') || '';
    if(provided) await storage.put('editToken', provided);
  }
  return acl;
}
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function isSafeKey(k){ return typeof k === 'string' && !UNSAFE_KEYS.has(k); }
function applyOps(snap, ops){
  if(!snap.nodes || typeof snap.nodes !== 'object' || Array.isArray(snap.nodes)) snap.nodes = {};
  for(const op of (ops || [])){
    if(op && op.t === 'node' && op.id && isSafeKey(op.id) && op.n && typeof op.n === 'object' && !Array.isArray(op.n)) snap.nodes[op.id] = op.n;
    else if(op && op.t === 'del' && op.id && isSafeKey(op.id)) delete snap.nodes[op.id];
    // `nodes` is only ever changed node by node: a meta op replacing it with a
    // string made every later node op throw, and the room answered 500 for good.
    // `__parts` marks a snapshot stored in parts (see commitSnapshot), never a map.
    else if(op && op.t === 'meta' && op.k && isSafeKey(op.k) && op.k !== 'nodes' && op.k !== '__parts') snap[op.k] = op.v;
  }
  return snap;
}

// Record a signed-in NON-owner who accessed the map, so the owner can see who has
// opened the shared link. Throttled to at most one storage write per visitor per minute.
async function recordVisitor(storage, ident, acl){
  if(!ident || !acl || String(acl.ownerId) === ident.sub) return;
  const v = await storage.get('visitors') || {};
  const prev = v[ident.sub]; const now = Date.now();
  if(prev && (now - (prev.lastSeen || 0)) < 60000) return;   // throttle
  const role = (acl.members && acl.members[ident.sub]) ? acl.members[ident.sub].role : 'link';
  v[ident.sub] = { login: ident.login || '', lastSeen: now, role };
  const keys = Object.keys(v);
  if(keys.length > 50){ keys.sort((a,b)=>(v[a].lastSeen||0)-(v[b].lastSeen||0)); for(let i=0;i<keys.length-50;i++) delete v[keys[i]]; }
  await storage.put('visitors', v);
}

// Every write to the snapshot bumps snapRev. A shared map's viewers poll it:
// GET ?since=<rev> answers 204 with no body while it is unchanged, so an idle
// poll neither reads the map from storage nor sends it down again.
async function bumpRev(storage){
  const rev = ((await storage.get('snapRev')) | 0) + 1;
  await storage.put('snapRev', rev);
  return rev;
}
const revHeader = rev => ({ 'X-Map-Rev': String(rev) });

export async function handleCollabHttp(storage, env, request){
  const url = new URL(request.url);
  const after = (url.pathname.split('/api/collab/')[1] || '');
  const sub = after.split('/').slice(1).join('/');     // '', 'acl', 'acl/<id>', 'link'
  const method = request.method;

  // -------- ACL management (owner only) --------
  if(sub === 'acl' || sub.startsWith('acl/') || sub === 'link'){
    const { d, ident, acl, editToken } = await authz(storage, env, request, 'admin', true);
    if(!d.ok) return { status: d.status, body: { error: d.status === 401 ? 'sign in required' : 'owner only' } };
    let cur = await applyClaims(storage, d, ident, acl, editToken, request);
    cur = cur || await storage.get('acl');

    if(sub === 'acl' && method === 'GET'){
      const visitors = await storage.get('visitors') || {};
      return { status: 200, body: { ownerId: cur.ownerId, ownerLogin: cur.ownerLogin, members: cur.members || {}, linkAccess: cur.linkAccess || 'none', visitors } };
    }
    if(sub === 'acl' && method === 'POST'){
      let b; try{ b = await request.json(); }catch(e){ return { status: 400, body: { error: 'bad json' } }; }
      const uid = String((b && b.userId) || '').trim();
      const role = (b && b.role === 'viewer') ? 'viewer' : 'editor';
      if(!uid) return { status: 400, body: { error: 'userId required' } };
      if(!isSafeKey(uid)) return { status: 400, body: { error: 'invalid userId' } };
      if(uid === String(cur.ownerId)) return { status: 400, body: { error: 'already the owner' } };
      cur.members = cur.members || {};
      cur.members[uid] = { role, login: String((b && b.login) || '') };
      await storage.put('acl', cur);
      return { status: 200, body: { ok: true, members: cur.members } };
    }
    if(sub.startsWith('acl/') && method === 'DELETE'){
      let uid = '';
      try{ uid = decodeURIComponent(sub.slice('acl/'.length)); }
      catch{ return { status: 400, body: { error: 'bad userId' } }; }
      if(cur.members && cur.members[uid]){ delete cur.members[uid]; await storage.put('acl', cur); }
      return { status: 200, body: { ok: true, members: cur.members || {} } };
    }
    if(sub === 'link' && method === 'POST'){
      let b; try{ b = await request.json(); }catch(e){ return { status: 400, body: { error: 'bad json' } }; }
      const access = ['none','view','edit','view-auth','edit-auth'].includes(b && b.access) ? b.access : 'none';
      cur.linkAccess = access;
      await storage.put('acl', cur);
      return { status: 200, body: { ok: true, linkAccess: access } };
    }
    return { status: 405, body: { error: 'method not allowed' } };
  }

  // -------- Map snapshot API --------
  if(method === 'GET'){
    const { d, ident, acl } = await authz(storage, env, request, 'read', false);
    if(!d.ok) return { status: d.status, body: { error: d.status === 401 ? 'sign in required' : 'no access' } };
    await recordVisitor(storage, ident, acl);
    const rev = (await storage.get('snapRev')) | 0;
    const since = url.searchParams.get('since');
    if(since !== null && since !== '' && Number(since) === rev) return { status: 204, body: null, headers: revHeader(rev) };
    const snap = await readMap(storage);
    return snap ? { status: 200, body: snap, headers: revHeader(rev) } : { status: 404, body: { error: 'not found' } };
  }
  if(method === 'PUT'){
    let m; try{ m = await request.json(); }catch(e){ return { status: 400, body: { error: 'bad json' } }; }
    if(!isWholeMap(m)) return { status: 400, body: { error: 'map object required' } };
    const { d, ident, acl, editToken } = await authz(storage, env, request, 'write', true);   // PUT may claim ownership
    if(!d.ok) return { status: d.status, body: { error: d.status === 401 ? 'sign in required' : 'no edit access' } };
    // A room can ask, when it is first written, to have no live-session socket: an
    // open socket lets anyone who knows the room id (a view link has it) overwrite
    // the map. Only the first write may ask, so it cannot close an existing room.
    if(!acl && !editToken && request.headers.get('X-Room-Socket') === 'off') await storage.put('noSocket', true);
    const aclAfter = await applyClaims(storage, d, ident, acl, editToken, request);
    await recordVisitor(storage, ident, aclAfter || acl);
    const rev = await commitSnapshot(storage, m);
    return { status: 200, body: { ok: true }, headers: revHeader(rev) };
  }
  if(method === 'PATCH'){
    const { d, ident, acl, editToken } = await authz(storage, env, request, 'write', false);  // PATCH never claims
    if(!d.ok) return { status: d.status, body: { error: d.status === 401 ? 'sign in required' : 'no edit access' } };
    await applyClaims(storage, d, ident, acl, editToken, request);
    await recordVisitor(storage, ident, acl);
    let body; try{ body = await request.json(); }catch(e){ return { status: 400, body: { error: 'bad json' } }; }
    const ifMatch = request.headers.get('If-Match');
    const headerRev = ifMatch && /^\s*(?:W\/)?"?(\d+)"?\s*$/.exec(ifMatch);
    const baseRev = headerRev ? Number(headerRev[1]) : (Number.isInteger(body && body.baseRev) ? body.baseRev : null);
    const curRev = (await storage.get('snapRev')) | 0;
    if(baseRev !== null && baseRev !== curRev){
      return { status: 409, body: { error: 'conflict', rev: curRev }, headers: revHeader(curRev) };
    }
    const ops = Array.isArray(body && body.ops) ? body.ops : [];
    const snap = applyOps(await readMap(storage) || { nodes: {} }, ops);
    const rev = await commitSnapshot(storage, snap);
    return { status: 200, body: { ok: true, map: snap }, headers: revHeader(rev) };
  }
  return { status: 405, body: { error: 'method not allowed' } };
}

// ---- Live-session WebSocket -------------------------------------------------
// A browser WebSocket cannot set headers, so the socket's identity rides on the
// upgrade URL as ?token=<jwt> - the same JWT /api/session minted and the HTTP
// API reads as a Bearer. An unverifiable token simply means anonymous.
export async function socketIdentity(env, request){
  const secret = env && env.AUTH_SECRET; if(!secret) return null;
  let token = ''; try{ token = new URL(request.url).searchParams.get('token') || ''; }catch(e){ return null; }
  if(!token) return null;
  const p = await verifyJWT(token, secret); if(!p || p.sub == null) return null;
  return { sub: String(p.sub), login: p.login || '' };
}
// The socket is gated like the HTTP API: `read` to join, `write` to store a
// snapshot or relay an op. A room without an access list (a live session of an
// unpublished map) stays open. The ACL is re-read on every call so a revoke
// takes effect mid-session, and a socket never claims ownership - that stays
// with the first authed PUT.
export async function socketAllowed(storage, identity, need){
  if(await storage.get('noSocket')) return false;      // made for the HTTP API only (X-Room-Socket: off)
  const acl = await storage.get('acl');
  if(!acl) return true;
  const editToken = await storage.get('editToken');
  return authorizeRequest({ acl, editToken, identity, tokenHeader: '', need, allowClaim: false }).ok;
}

// The only peer messages the room passes on. welcome/join/leave/name are the
// room's own to send; a peer forging one (a 'welcome' carrying a snapshot makes
// every joining guest adopt it) is dropped, whatever its access.
const RELAYED = new Set(['op', 'cur', 'ping']);
export function isRelayedPeerMessage(m){ return !!m && typeof m === 'object' && RELAYED.has(m.t); }

// ---- large live-session messages, sent in parts ----------------------------
// The room keeps the latest snapshot for late joiners in one storage value, and
// a SQLite-backed Durable Object refuses a value over 8 MB. A map with a few
// attached images passed that, so its snapshot was never stored and a joiner
// opened an old or empty map. The client splits any message over about 1M
// characters into parts (public/app.js, COLLAB_PART_CHARS); the room stores a
// snapshot's parts under their own keys and replays them to a joiner, and
// relays an op's parts like the op itself.
export const MAX_SNAPSHOT_PARTS = 64;
export const MAX_PART_CHARS = 2 * 1024 * 1024;
const PART_ID_RE = /^[\w-]{1,40}$/;
export function isValidPart(m){
  return !!m && typeof m === 'object' && m.t === 'part' && (m.k === 'op' || m.k === 'snapshot')
    && typeof m.id === 'string' && PART_ID_RE.test(m.id)
    && Number.isInteger(m.n) && m.n >= 1 && m.n <= MAX_SNAPSHOT_PARTS
    && Number.isInteger(m.i) && m.i >= 0 && m.i < m.n
    && typeof m.d === 'string' && m.d.length <= MAX_PART_CHARS;
}
const partKey = (id, i) => 'snapPart:' + id + ':' + i;
const uploadKey = sender => 'snapUp:' + sender;
async function deleteParts(storage, id, n){
  if (typeof id !== 'string' || !Number.isInteger(n)) return;
  for (let i = 0; i < Math.min(n, MAX_SNAPSHOT_PARTS); i++) await storage.delete(partKey(id, i));
}
// The one place the stored snapshot changes: the old one's parts go with it.
// Returns the new revision.
async function commitSnapshot(storage, value){
  const old = await storage.get('snapshot');
  await storage.put('snapshot', value);
  const rev = await bumpRev(storage);
  if (old && old.__parts && !(value.__parts && value.id === old.id)) await deleteParts(storage, old.id, old.__parts);
  return rev;
}
// A map sent whole. A value shaped like the parts record would point readers at
// parts the sender never uploaded, so it is refused.
const isWholeMap = v => !!v && typeof v === 'object' && !Array.isArray(v) && !('__parts' in v);
// A whole snapshot in one message.
export async function storeSnapshot(storage, value){
  if (!isWholeMap(value)) return false;
  await commitSnapshot(storage, value);
  return true;
}
// One part of a snapshot. Each sender has at most one upload in progress: a new
// one from the same sender replaces it, so two peers saving at once never
// cancel each other. Returns true when this part completed the snapshot.
export async function storeSnapshotPart(storage, sender, m){
  if (!isValidPart(m) || m.k !== 'snapshot') return false;
  const id = String(sender) + '.' + m.id;
  let up = await storage.get(uploadKey(sender));
  if (!up || up.id !== id || up.n !== m.n){
    if (up) await deleteParts(storage, up.id, up.n);
    up = { id, n: m.n, have: [] };
  }
  if (!up.have.includes(m.i)){ await storage.put(partKey(id, m.i), m.d); up.have.push(m.i); }
  if (up.have.length < up.n){ await storage.put(uploadKey(sender), up); return false; }
  await storage.delete(uploadKey(sender));
  await commitSnapshot(storage, { __parts: up.n, id });
  return true;
}
// A sender that leaves mid-upload leaves nothing behind.
export async function dropSnapshotUpload(storage, sender){
  const up = await storage.get(uploadKey(sender));
  if (!up) return;
  await deleteParts(storage, up.id, up.n);
  await storage.delete(uploadKey(sender));
}
// What a joiner is sent: the snapshot itself, or how many parts follow. Parts
// are read one at a time (readSnapshotPart) so a large map is never all in the
// object's memory at once.
export async function readSnapshot(storage){
  const s = await storage.get('snapshot');
  if (!s) return { snapshot: null, n: 0, id: null };
  if (!s.__parts) return { snapshot: s, n: 0, id: null };
  if (!Number.isInteger(s.__parts) || s.__parts < 1 || s.__parts > MAX_SNAPSHOT_PARTS) return { snapshot: null, n: 0, id: null };
  return { snapshot: null, n: s.__parts, id: s.id };
}
export async function readSnapshotPart(storage, id, i, n){
  const d = await storage.get(partKey(id, i));
  return typeof d === 'string' ? { t: 'part', k: 'snapshot', id: 'room', i, n, d } : null;
}
// The stored map as one object, for the HTTP API. A live session and a published
// link share the room, so what a #shared= viewer asks for may have been stored in
// parts; the bare parts record used to be sent as if it were the map, and every
// viewer's map went blank. Throws when the parts cannot be read back (the caller
// answers 500): "no map" would let the next PATCH write an empty one over it.
const MAX_HTTP_MAP_CHARS = 24 * 1024 * 1024;   // joined here in memory, and an object has 128 MB
async function readMap(storage){
  const s = await readSnapshot(storage);
  if (!s.n) return s.snapshot;
  let text = '';
  for (let i = 0; i < s.n; i++){
    const part = await readSnapshotPart(storage, s.id, i, s.n);
    if (!part) throw new Error('snapshot part missing');
    text += part.d;
    if (text.length > MAX_HTTP_MAP_CHARS) throw new Error('snapshot too large');
  }
  const map = (JSON.parse(text) || {}).map;    // the parts spell the client's {t:'snapshot', map} message
  if (!isWholeMap(map)) throw new Error('snapshot unreadable');
  return map;
}
