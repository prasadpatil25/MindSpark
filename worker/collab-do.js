// MindSpark live collaboration - one Durable Object instance per map "room".
// It is a dependency-free RELAY: it broadcasts ops + cursor/presence between
// connected clients and keeps one opaque latest snapshot in storage so that a
// late joiner can sync immediately. It never parses the map model itself.
// Uses the WebSocket Hibernation API so idle rooms cost nothing.
import { DurableObject } from 'cloudflare:workers';
import { handleCollabHttp, socketIdentity, socketAllowed, isRelayedPeerMessage,
         isValidPart, storeSnapshot, storeSnapshotPart, dropSnapshotUpload, readSnapshot, readSnapshotPart } from './collab-http.js';

const COLORS = ['#e0613a','#3a6ea5','#2e9e6b','#9a5bb8','#d0902e','#c14d7a','#1f8a8a','#b8513a'];

export class CollabRoom extends DurableObject {
  async fetch(request){
    if (request.headers.get('Upgrade') !== 'websocket') return this._http(request);
    // The identity rides on the URL as ?token= (see collab-http.js). A room with
    // an access list is gated here exactly like its HTTP API: `read` to join,
    // and the same 401 (anonymous) / 403 (stranger) the API answers.
    const identity = await socketIdentity(this.env, request);
    if (!(await socketAllowed(this.ctx.storage, identity, 'read')))
      return new Response(identity ? 'Forbidden' : 'Unauthorized', { status: identity ? 403 : 401 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);                       // hibernatable

    const taken = new Set();
    for (const w of this.ctx.getWebSockets()) { const a=this._att(w); if(a) taken.add(a.color); }
    const color = COLORS.find(c=>!taken.has(c)) || COLORS[Math.floor(Math.random()*COLORS.length)];
    const id = crypto.randomUUID().slice(0,8);
    server.serializeAttachment({ id, color, name:'', identity });

    // A large snapshot is stored in parts (see collab-http.js); the welcome says
    // how many follow, and they are read and sent one at a time.
    const snap = await readSnapshot(this.ctx.storage);
    server.send(JSON.stringify({ t:'welcome', id, color, snapshot: snap.snapshot, snapshotParts: snap.n, peers: this._peers(server) }));
    for (let i = 0; i < snap.n; i++){
      const part = await readSnapshotPart(this.ctx.storage, snap.id, i, snap.n);
      if (!part) break;                                     // the joiner gives up waiting and carries on without it
      server.send(JSON.stringify(part));
    }
    this._broadcast(server, { t:'join', id, color });
    return new Response(null, { status:101, webSocket: client });
  }

  // Durable shared-map HTTP API with identity-based ACLs. All policy + routing lives
  // in the (Cloudflare-free, unit-tested) collab-http module; here we just add CORS.
  async _http(request){
    // An Origin never ends in "/", so a trailing slash in the setting would refuse
    // every browser. Trimmed the way oauth-worker.js trims it.
    const origin = ((this.env && this.env.ALLOWED_ORIGIN) || '*').replace(/\/+$/, '') || '*';
    const cors = { 'Access-Control-Allow-Origin': origin,
                   'Access-Control-Allow-Methods': 'GET, PUT, PATCH, POST, DELETE, OPTIONS',
                   'Access-Control-Allow-Headers': 'Content-Type, X-Edit-Token, Authorization',
                   'Access-Control-Expose-Headers': 'X-Map-Rev' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res; try{ res = await handleCollabHttp(this.ctx.storage, this.env, request); }
    catch(e){ res = { status: 500, body: { error: 'server error' } }; }
    const headers = { ...cors, ...(res.headers || {}) };
    if (res.body == null) return new Response(null, { status: res.status, headers });   // 204: unchanged since the caller's rev
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { ...headers, 'Content-Type': 'application/json' } });
  }

  async webSocketMessage(ws, message){
    let m; try{ m = JSON.parse(message); }catch{ return; }
    const me = this._att(ws) || {};
    // `write` is decided per message against the ACL as it is now, so a revoke
    // takes effect on the next edit. Cursors, names and pings are not writes.
    const mayWrite = () => socketAllowed(this.ctx.storage, me.identity || null, 'write');
    if (m.t === 'snapshot'){ if (await mayWrite()) await this._store(() => storeSnapshot(this.ctx.storage, m.map)); return; }   // store opaque
    if (m.t === 'part'){
      if (!isValidPart(m) || !(await mayWrite())) return;    // parts carry ops and snapshots: both are writes
      if (m.k === 'snapshot'){ await this._store(() => storeSnapshotPart(this.ctx.storage, me.id, m)); return; }
      m.from = me.id; this._broadcast(ws, m);                // an op too large for one message
      return;
    }
    if (m.t === 'name'){
      const name = String(m.name||'').slice(0,40);
      ws.serializeAttachment({ ...me, name });
      this._broadcast(ws, { t:'name', id: me.id, name });
      return;
    }
    if (!isRelayedPeerMessage(m)) return;                          // welcome/join/leave/name are the room's to send, never a peer's
    if (m.t === 'op' && !(await mayWrite())) return;         // a viewer's edits go nowhere
    m.from = me.id;                                          // tag ops/cursor with sender, relay to others
    this._broadcast(ws, m);
  }
  async webSocketClose(ws){ await this._leave(ws); }
  async webSocketError(ws){ await this._leave(ws); }
  // A storage write that fails (a value over the limit from an older client)
  // must not take the message handler down with it.
  async _store(fn){ try{ await fn(); }catch(e){ console.warn('collab: snapshot not stored:', e && e.message); } }

  _att(ws){ try{ return ws.deserializeAttachment(); }catch{ return null; } }
  _peers(except){
    const out=[]; for(const w of this.ctx.getWebSockets()){ if(w===except) continue; const a=this._att(w); if(a) out.push({id:a.id,color:a.color,name:a.name||''}); }
    return out;
  }
  _broadcast(sender, data){
    const s = JSON.stringify(data);
    for(const w of this.ctx.getWebSockets()){ if(w===sender) continue; try{ w.send(s); }catch{} }
  }
  async _leave(ws){
    const me=this._att(ws)||{}; try{ ws.close(); }catch{} this._broadcast(ws, { t:'leave', id: me.id });
    if (me.id) await this._store(() => dropSnapshotUpload(this.ctx.storage, me.id));   // a half-sent snapshot is not kept
  }
}
