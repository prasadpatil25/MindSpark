/**
 * MindSpark - open-source mind mapping server.
 *
 * ZERO dependencies. Uses Node's built-in HTTP server and built-in SQLite.
 * No `npm install` required. Just:
 *
 * 
 *   node server.js
 *
 * Requires Node.js >= 22 (for the built-in node:sqlite module).
 *
 * Environment variables (all optional):
 *   PORT          – HTTP port            (default 3000)
 *   HOST          – address to listen on (default 127.0.0.1 - this machine only;
 *                   0.0.0.0 to serve the network, ideally with ACCESS_TOKEN)
 *   DB_PATH       – SQLite database file (default ./data/mindspark.db)
 *   PUBLIC        – static files dir     (default ./public)
 *   MAX_BODY_MB   – largest map a save may send, in MB (default 32)
 *   VERSION_WINDOW_SECONDS – saves this close together refine one history
 *                   version instead of adding one (default 60)
 *   ACCESS_TOKEN  – require this token: open /?token=<it> once per browser
 *                   (sets a cookie), or send "Authorization: Bearer <it>"
 *   ALLOWED_HOSTS – extra host names this server answers to, comma-separated,
 *                   e.g. maps.example.com behind a reverse proxy ("*" = any)
 *
 * There are no accounts. Without ACCESS_TOKEN, anyone who can reach the port
 * can read and change every map - which is why the default is 127.0.0.1.
 */

'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const HOST = (process.env.HOST || '127.0.0.1').trim();
const MAX_BODY = Math.round((Number(process.env.MAX_BODY_MB) > 0 ? Number(process.env.MAX_BODY_MB) : 32) * 1048576);
const ACCESS_TOKEN = (process.env.ACCESS_TOKEN || '').trim();
const ALLOWED_HOSTS = new Set((process.env.ALLOWED_HOSTS || '').split(/[\s,]+/).map(h => h.trim().toLowerCase()).filter(Boolean));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'mindspark.db');
// PUBLIC collides with a standard Windows env var of the same name
// (C:\Users\Public) that every Windows machine inherits - reading it blindly
// would send static requests to the wrong folder. MS_PUBLIC is the
// unambiguous override; the legacy PUBLIC name is still honoured when it is
// not just the OS default. (The pkg launcher sets PUBLIC to the snapshot
// path, which never matches the Windows default, so that flow is unaffected.)
const PUBLIC =
  process.env.MS_PUBLIC ||
  (process.env.PUBLIC && !(process.platform === 'win32' && /^[a-zA-Z]:[\\/]Users[\\/]Public$/i.test(process.env.PUBLIC)) ? process.env.PUBLIC : null) ||
  path.join(__dirname, 'public');

// ---- database ------------------------------------------------------------
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
// WAL lets the list and a map be read while a save is being written, and makes
// each autosave one append to the log instead of a rewrite of the journal, and
// synchronous=NORMAL is the safe setting under WAL: a power cut can lose the
// last save, never corrupt the file. busy_timeout covers a second process (a
// backup script, the sqlite3 shell) briefly holding the lock.
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
db.exec(`
  CREATE TABLE IF NOT EXISTS maps (
    id      TEXT PRIMARY KEY,
    title   TEXT NOT NULL DEFAULT 'Untitled map',
    color   TEXT,
    data    TEXT NOT NULL,
    updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS map_versions (
    id    TEXT NOT NULL,
    ts    INTEGER NOT NULL,
    data  TEXT NOT NULL,
    PRIMARY KEY (id, ts)
  );
  CREATE INDEX IF NOT EXISTS idx_versions_id ON map_versions (id, ts DESC);
  CREATE TABLE IF NOT EXISTS version_blobs (
    hash TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS folders (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL DEFAULT 'Folder',
    parent_id TEXT,
    updated   INTEGER NOT NULL
  );
`);
// Each map carries a revision, bumped on every write. A client sends the one it
// last saw (If-Match) and a save from a tab that missed a change elsewhere gets
// 409 instead of overwriting it - two tabs, or two people on one server, used to
// overwrite each other without a word. Added to databases made before it.
const mapColumns = new Set(db.prepare('PRAGMA table_info(maps)').all().map(c => c.name));
if (!mapColumns.has('rev'))
  db.exec('ALTER TABLE maps ADD COLUMN rev INTEGER NOT NULL DEFAULT 1');
// The list has never returned `pinned`, so only the open map ever showed its pin;
// `folder_id` would have hit the same gap. Both are columns rather than fields
// read out of `data`, because the list is a single query and parsing every map to
// find them would cost the whole list on every sidebar refresh.
if (!mapColumns.has('pinned'))
  db.exec('ALTER TABLE maps ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
if (!mapColumns.has('folder_id'))
  db.exec('ALTER TABLE maps ADD COLUMN folder_id TEXT');
const Q = {
  list:   db.prepare('SELECT id, title, color, updated, pinned, folder_id AS folderId FROM maps ORDER BY updated DESC'),
  get:    db.prepare('SELECT data, rev FROM maps WHERE id = ?'),
  rev:    db.prepare('SELECT rev FROM maps WHERE id = ?'),
  insert: db.prepare('INSERT INTO maps (id,title,color,data,updated,pinned,folder_id,rev) VALUES (?,?,?,?,?,?,?,1)'),
  update: db.prepare('UPDATE maps SET title=?, color=?, data=?, updated=?, pinned=?, folder_id=?, rev=rev+1 WHERE id=?'),
  del:    db.prepare('DELETE FROM maps WHERE id = ?'),
  // folders
  fAll:    db.prepare('SELECT id, name, parent_id AS parentId, updated FROM folders ORDER BY name, id'),
  fGet:    db.prepare('SELECT id, name, parent_id AS parentId, updated FROM folders WHERE id = ?'),
  fInsert: db.prepare('INSERT INTO folders (id,name,parent_id,updated) VALUES (?,?,?,?)'),
  fUpdate: db.prepare('UPDATE folders SET name=?, parent_id=?, updated=? WHERE id=?'),
  fDel:    db.prepare('DELETE FROM folders WHERE id = ?'),
  fReparent: db.prepare('UPDATE folders SET parent_id=? WHERE parent_id=?'),
  fMaps:   db.prepare('SELECT id FROM maps WHERE folder_id = ?'),
  mapData: db.prepare('SELECT data FROM maps WHERE id = ?'),
  // Re-filing a map IS a write to it, so it bumps `rev` like any other: a tab that
  // still holds the map then meets the usual 409 instead of saving its old
  // `folderId` back over the move.
  mapRefile: db.prepare('UPDATE maps SET folder_id=?, data=?, rev=rev+1 WHERE id=?'),
  mapFolder: db.prepare('UPDATE maps SET folder_id=?, rev=rev+1 WHERE id=?'),
  // version history
  vLatest: db.prepare('SELECT ts, data FROM map_versions WHERE id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1'),
  vUpdate: db.prepare('UPDATE map_versions SET data = ? WHERE id = ? AND ts = ?'),
  vInsert: db.prepare('INSERT OR REPLACE INTO map_versions (id,ts,data) VALUES (?,?,?)'),
  vList:   db.prepare('SELECT ts FROM map_versions WHERE id = ? ORDER BY ts DESC LIMIT 100'),
  vGet:    db.prepare('SELECT data FROM map_versions WHERE id = ? AND ts = ?'),
  vDelOld: db.prepare('DELETE FROM map_versions WHERE id = ? AND ts NOT IN (SELECT ts FROM map_versions WHERE id = ? ORDER BY ts DESC LIMIT 50)'),
  vDelAll: db.prepare('DELETE FROM map_versions WHERE id = ?'),
  bInsert: db.prepare('INSERT OR IGNORE INTO version_blobs (hash, data) VALUES (?, ?)'),
  bGet:    db.prepare('SELECT data FROM version_blobs WHERE hash = ?'),
  bDel:    db.prepare('DELETE FROM version_blobs WHERE hash = ?'),
  bUsed:   db.prepare('SELECT 1 FROM map_versions WHERE instr(data, ?) > 0 LIMIT 1'),
  vStale:  db.prepare('SELECT data FROM map_versions WHERE id = ? ORDER BY ts DESC LIMIT -1 OFFSET 50'),
  vAll:    db.prepare('SELECT data FROM map_versions WHERE id = ?')
};
// Deduplicate large inline data:image/* strings inside version snapshots only.
// Live map rows and client API responses stay byte-identical; old un-deduped
// versions continue to read transparently.
const BLOB_PREFIX = '__msblob__:';
const BLOB_MIN_LEN = 4096;
const BLOB_RE = /"data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+"/g;
const BLOB_TOKEN_RE = /"__msblob__:([0-9a-f]{64})"/g;
const packVersionData = (data) => {
  if (!data || data.length < BLOB_MIN_LEN || !data.includes('data:image/')) return data;
  return data.replace(BLOB_RE, (quoted) => {
    if (quoted.length < BLOB_MIN_LEN) return quoted;
    const raw = quoted.slice(1, -1);
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    Q.bInsert.run(hash, raw);
    return '"' + BLOB_PREFIX + hash + '"';
  });
};
// Not cached: the lookup is a primary-key read, and holding images in memory
// would cost megabytes apiece for the life of the process.
const unpackVersionData = (data) => {
  if (!data || !data.includes(BLOB_PREFIX)) return data;
  return data.replace(BLOB_TOKEN_RE, (quoted, hash) => {
    const row = Q.bGet.get(hash);
    return row ? JSON.stringify(row.data) : quoted;
  });
};
const blobHashes = (data) => data && data.includes(BLOB_PREFIX)
  ? Array.from(data.matchAll(BLOB_TOKEN_RE), (m) => m[1]) : [];
// Delete the images that only the versions in `gone` used. Call it after those
// versions are dropped or overwritten; `kept` is the version just written.
// Asking whether an image is still in use reads every stored version, so it is
// asked only about images that actually left: a text edit asks about none.
const pruneBlobs = (gone, kept) => {
  const still = new Set(blobHashes(kept));
  for (const hash of new Set(gone.flatMap(blobHashes)))
    if (!still.has(hash) && !Q.bUsed.get(BLOB_PREFIX + hash)) Q.bDel.run(hash);
};
// Run fn() as one transaction. A save is up to five statements (the map, its
// revision, the newest version, a new version, the prune); outside a
// transaction each was committed - and synced to disk - on its own, and a
// failure part way left the map and its history out of step.
const inTransaction = (fn) => {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
};
const upsert = (m) => inTransaction(() => {
  const data = JSON.stringify(m);
  const updated = m.updated || Date.now();
  const pinned = m.pinned ? 1 : 0;
  const folderId = (typeof m.folderId === 'string' && m.folderId) ? m.folderId : null;
  const existing = Q.mapData.get(m.id);   // before the write: see the no-op check below
  const r = Q.update.run(m.title || 'Untitled map', m.color || null, data, updated, pinned, folderId, m.id);
  if (r.changes === 0) Q.insert.run(m.id, m.title || 'Untitled map', m.color || null, data, updated, pinned, folderId);
  const rev = Q.rev.get(m.id).rev;
  // Skip versioning entirely when content is unchanged: a no-op autosave that
  // re-sends identical JSON needs no new snapshot, so packVersionData (a full
  // JSON scan plus SHA-256 of any large images) and the version insert/update
  // / prune are all avoided. Existing data is read before the update above so
  // the comparison is against what was stored, not what we just wrote.
  if (existing && existing.data === data) return rev;
  // Snapshot a version only when the content actually changed (skips no-op autosaves),
  // then prune to the most recent 50 per map. Saves within a minute of the newest
  // version refine that version instead of adding one: autosave runs after every
  // 0.6s pause in editing, so a version per save let the 50-version cap cover only
  // the last few minutes - and wrote a full copy of the map (images included) each time.
  // Versions are stamped with this server's clock, not the client's `updated`:
  // after one save from a device whose clock ran ahead, every save from a
  // correct one looked less than a minute newer than that future-dated version,
  // so it kept refining it and history stopped growing until the clock caught
  // up. Versions stamped in the future by older servers are left alone.
  const now = Date.now();
  const last = Q.vLatest.get(m.id, now);
  const packed = packVersionData(data);
  if (!last || last.data !== packed) {
    if (last && now - last.ts < VERSION_WINDOW_MS) {
      Q.vUpdate.run(packed, m.id, last.ts);
      pruneBlobs([last.data], packed);
    } else {
      Q.vInsert.run(m.id, now, packed);
      const stale = Q.vStale.all(m.id).map((v) => v.data);
      if (stale.length) { Q.vDelOld.run(m.id, m.id); pruneBlobs(stale, packed); }
    }
  }
  return rev;
});
// ---- folders ----------------------------------------------------------------
// A folder is a row: id, name, parent_id, updated. The id is what a map names in
// its `folder_id`, so moving a folder never rewrites a map.
//
// Deleting one is a single transaction that does what cloud mode reaches with a
// tombstone: the maps filed directly in it move up a level (their `data` too, so
// the column and the map never disagree), child folders move up, and only
// `deleteMaps` takes the maps with it - the explicit choice, never the default.
const upsertFolder = (f) => inTransaction(() => {
  if (Q.fUpdate.run(f.name, f.parentId, f.updated, f.id).changes === 0)
    Q.fInsert.run(f.id, f.name, f.parentId, f.updated);
});
// How deep a folder may nest, counting one at the top as level 1. Same number as
// MAX_FOLDER_DEPTH in public/app.js, and the same walk below: the client refuses
// such a move before asking, and this is the answer when it does not.
const FOLDER_DEPTH = 10;
// Why a folder cannot be filed where it was asked to go, or null when it can: it
// would sit inside itself, or push its own subtree past FOLDER_DEPTH. A chain the
// tree can only flatten is not what the user asked for, so it is refused here.
const folderMoveError = (id, parentId) => {
  if (!parentId) return null;
  if (parentId === id) return 'a folder cannot be filed inside itself';
  const rows = Q.fAll.all();
  const byId = new Map(rows.map(r => [r.id, r]));
  const seen = new Set([id]);
  let cur = parentId, levels = 1;                     // the folder being moved
  while (cur) {
    if (seen.has(cur)) return 'that would create a loop between folders';
    seen.add(cur);
    const row = byId.get(cur);
    if (!row) break;
    levels++;
    cur = row.parentId;
  }
  // The subtree keeps its shape, so its height counts too.
  const kids = new Map();
  for (const r of rows) { if (!r.parentId) continue; if (!kids.has(r.parentId)) kids.set(r.parentId, []); kids.get(r.parentId).push(r.id); }
  let height = 1;
  const stack = [[id, 1]], walked = new Set();
  while (stack.length) {
    const [at, d] = stack.pop();
    if (walked.has(at)) continue;
    walked.add(at);
    if (d > height) height = d;
    for (const child of kids.get(at) || []) stack.push([child, d + 1]);
  }
  if (levels - 1 + height > FOLDER_DEPTH) return 'that would nest folders more than ' + FOLDER_DEPTH + ' levels deep';
  return null;
};
// The parent a deleted folder's contents move to: its own parent, or the top
// level when that row is gone (hand-edited data, or a parent deleted first).
const folderParent = (folder) => {
  const pid = folder.parentId || null;
  return pid && Q.fGet.get(pid) ? pid : null;
};
const refileMap = (id, folderId) => {
  const row = Q.mapData.get(id);
  if (!row) return;
  let m = null;
  try { m = JSON.parse(row.data); } catch { /* unreadable: the column moves, the bytes stay as they are */ }
  if (!m) { Q.mapFolder.run(folderId, id); return; }
  if (folderId) m.folderId = folderId; else delete m.folderId;
  Q.mapRefile.run(folderId, JSON.stringify(m), id);
};
// Remove maps with their history and the images only that history used. The one
// way a map row goes, so a folder delete cannot leave its images behind (it did:
// they stayed in version_blobs for good). Call it inside a transaction.
const dropMaps = (ids) => {
  const gone = ids.flatMap((id) => Q.vAll.all(id).map((v) => v.data));
  for (const id of ids) { Q.del.run(id); Q.vDelAll.run(id); }
  pruneBlobs(gone, '');
};
const deleteFolder = (id, deleteMaps) => {
  const folder = Q.fGet.get(id);
  if (!folder) return null;
  return inTransaction(() => {
    const parent = folderParent(folder);
    const maps = Q.fMaps.all(id).map(r => r.id);
    Q.fReparent.run(parent, id);
    if (deleteMaps) dropMaps(maps);
    else for (const mapId of maps) refileMap(mapId, parent);
    Q.fDel.run(id);
    return { moved: deleteMaps ? 0 : maps.length, deleted: deleteMaps ? maps.length : 0 };
  });
};
// The revision named by If-Match ("12", or 12), or null when the request names
// none - an older client, /api/import, a script - which saves as it always did.
const ifMatchRev = (req) => {
  const h = req.headers['if-match'];
  const mm = typeof h === 'string' && h.trim().match(/^(?:W\/)?"?(\d+)"?$/);
  return mm ? Number(mm[1]) : null;
};
// The current revision if this write would overwrite a newer one, else null.
// A map that no longer exists is not a conflict: the save puts it back, as before.
// node:sqlite is synchronous, so nothing can write between this check and upsert().
const staleWrite = (req, id) => {
  const want = ifMatchRev(req);
  if (want === null) return null;
  const row = Q.rev.get(id);
  return row && row.rev !== want ? row.rev : null;
};
const revConflict = (res, rev) => {
  res.setHeader('ETag', '"' + rev + '"');
  return send(res, 409, { error: 'conflict', rev });
};
const VERSION_WINDOW_S = Number(process.env.VERSION_WINDOW_SECONDS);
const VERSION_WINDOW_MS = (process.env.VERSION_WINDOW_SECONDS && VERSION_WINDOW_S >= 0 ? VERSION_WINDOW_S : 60) * 1000;

// ---- map import (GPT integration) ---------------------------------------
const uid = () => Math.random().toString(36).slice(2, 9);

function buildMapFromSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('body must be a JSON object');
  const title = (typeof spec.title === 'string' && spec.title.trim()) ? spec.title.trim() : 'Imported map';
  const inNodes = Array.isArray(spec.nodes) ? spec.nodes : null;
  if (!inNodes || !inNodes.length) throw new Error('nodes[] is required and must be non-empty');
  const byId = new Map();
  for (const n of inNodes) {
    if (!n || typeof n.id !== 'string' || !n.id) throw new Error('every node needs a non-empty string id');
    if (byId.has(n.id)) throw new Error('duplicate node id: ' + n.id);
    if (typeof n.text !== 'string') throw new Error('node ' + n.id + ' is missing text');
    byId.set(n.id, n);
  }
  let rootId = (typeof spec.rootId === 'string' && spec.rootId) ? spec.rootId : null;
  if (rootId && !byId.has(rootId)) throw new Error('rootId does not match any node');
  if (!rootId) {
    const roots = inNodes.filter(n => n.parent == null);
    if (roots.length !== 1) throw new Error('exactly one root node (parent=null) required, found ' + roots.length);
    rootId = roots[0].id;
  }
  for (const n of inNodes) {
    if (n.id === rootId) continue;
    if (n.parent == null) throw new Error('node ' + n.id + ' has no parent (only the root may be parent-less)');
    if (!byId.has(n.parent)) throw new Error('node ' + n.id + ' references missing parent ' + n.parent);
    if (n.parent === n.id) throw new Error('node ' + n.id + ' is its own parent');
  }
  const N = byId.size;
  for (const n of inNodes) { let cur = n, hops = 0; while (cur && cur.id !== rootId) { cur = byId.get(cur.parent); if (++hops > N) throw new Error('cycle detected near node ' + n.id); } }
  const nodes = {};
  for (const n of inNodes) {
    const node = { id: n.id, text: String(n.text), parent: n.id === rootId ? null : n.parent,
      x: 0, y: 0, side: n.id === rootId ? 'root' : null, color: (typeof n.color === 'string' && n.color) ? n.color : '#fff' };
    if (typeof n.notes === 'string' && n.notes.trim()) node.notes = n.notes;
    if (n.collapsed === true) node.collapsed = true;
    if (n.tag != null && n.tag !== '') node.tag = String(n.tag);
    // Everything from here to the layoutConfig block mirrors
    // worker/import-core.js buildMapFromSpec() field for field - a spec must
    // import the same through the self-hosted server as through the Worker
    // (test/server-http.test.mjs compares the two).
    if (n.listType === 'ul' || n.listType === 'ol') { node.listType = n.listType; node.align = node.align || 'left'; }
    if (n.bold === true) node.bold = true;
    if (n.italic === true) node.italic = true;
    if (typeof n.highlight === 'string' && n.highlight.trim()) node.highlight = n.highlight.trim();
    else if (n.highlight === true) node.highlight = '#fff3a0';
    if (n.align === 'left' || n.align === 'center' || n.align === 'right') node.align = n.align;
    if (n.task === 'done' || n.task === 'todo') node.task = n.task;
    if (typeof n.marker === 'string') {
      const mk = n.marker.trim();
      if (mk && [...mk].length <= 2) node.marker = mk;
    }
    if (n.citation && typeof n.citation === 'object') {
      const c = n.citation, cit = {};
      if (Array.isArray(c.authors) && c.authors.length) cit.authors = c.authors.join(', ');
      else if (typeof c.authors === 'string' && c.authors.trim()) cit.authors = c.authors.trim();
      if (c.year != null) cit.year = c.year;
      if (typeof c.title === 'string' && c.title.trim()) cit.title = c.title.trim();
      if (typeof c.source === 'string' && c.source.trim()) cit.source = c.source.trim();
      if (typeof c.doi === 'string' && c.doi.trim()) cit.doi = c.doi.trim();
      else if (typeof c.arxiv === 'string' && c.arxiv.trim()) { cit.doi = 'arXiv:' + c.arxiv.trim(); if (!cit.source) cit.source = 'arXiv'; }
      if (Object.keys(cit).length) { node.citation = cit; node.ref = true; }
    }
    nodes[n.id] = node;
  }
  // Balance root branches like balanceRootSides(): first half right, second half left.
  const rootKids = inNodes.filter(n => n.id !== rootId && n.parent === rootId).map(n => n.id);
  const half = Math.ceil(rootKids.length / 2);
  rootKids.forEach((id, i) => { nodes[id].side = (i < half) ? 'right' : 'left'; });
  const links = Array.isArray(spec.links)
    ? spec.links.filter(l => l && byId.has(l.from) && byId.has(l.to))
                .map(l => { const o = { from: l.from, to: l.to }; if (l.label != null && l.label !== '') o.label = String(l.label); return o; })
    : [];
  const out = { id: uid(), title, titleAuto: false, color: (typeof spec.color === 'string' && spec.color) ? spec.color : '#e0613a',
           layout: 'balanced', rootId, nodes, links, _import: true, updated: Date.now() };
  // Layout knobs, bounded rather than trusted (same rules as the Worker).
  if (spec.layoutConfig && typeof spec.layoutConfig === 'object' && !Array.isArray(spec.layoutConfig)) {
    const t = spec.layoutConfig.timeline;
    if (t && typeof t === 'object' && !Array.isArray(t)) {
      const tl = {}, bounds = { gap: [8, 400], stem: [0, 300], indent: [0, 300] };
      for (const k of ['gap', 'stem', 'indent']) {
        if (typeof t[k] === 'number' && isFinite(t[k])) tl[k] = Math.min(bounds[k][1], Math.max(bounds[k][0], Math.round(t[k])));
      }
      if (typeof t.alternate === 'boolean') tl.alternate = t.alternate;
      if (t.start === 'above' || t.start === 'below') tl.start = t.start;
      if (Object.keys(tl).length) out.layoutConfig = { timeline: tl };
    }
  }
  return out;
}

// ---- extra Content-Security-Policy origins --------------------------------
// EXTRA_CONNECT_SRC="http://localhost:11434 https://api.mistral.ai" lets a
// self-hoster allow the origins of custom LLM providers (added in Preferences)
// without editing this file. It is appended to connect-src in BOTH places the
// browser reads a policy from: the response header below and the <meta> tag
// inside index.html, because the browser enforces the intersection of the two
// and a header alone would leave the meta blocking the request. Appending only
// (never replacing) keeps the allowlist an allowlist.
const EXTRA_CONNECT = (process.env.EXTRA_CONNECT_SRC || '').trim().split(/\s+/).filter(o => /^https?:\/\/[^\s'"<>]+$/.test(o)).join(' ');
const withExtraConnect = (policy) => EXTRA_CONNECT ? policy.replace(/(connect-src [^;"]+)/, '$1 ' + EXTRA_CONNECT) : policy;
// The page version targets the <meta> tag itself: index.html also mentions
// connect-src in the comment that explains the policy, and that must stay.
const withExtraConnectHtml = (html) => EXTRA_CONNECT
  ? html.replace(/(<meta http-equiv="Content-Security-Policy" content="[^"]*?connect-src [^;"]+)/, '$1 ' + EXTRA_CONNECT)
  : html;

// ---- tiny helpers --------------------------------------------------------
const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css',
  '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.ico':'image/x-icon',
  '.webmanifest':'application/manifest+json' };
// Response types worth gzipping - every text-ish MIME above, and nothing that
// is already compressed (png/ico). This Set is the decision: it used to sit here
// as a list of file EXTENSIONS that nothing read, beside a hand-rolled MIME
// substring match that made the real call, so editing it did nothing.
const COMPRESSIBLE = new Set([
  'text/html', 'text/javascript', 'text/css',
  'application/json', 'image/svg+xml', 'application/manifest+json',
]);
const GZIP_MIN = 1024;   // below this, the gzip header costs more than it saves
// `entry` is an optional file-cache row; when present its gzip is computed once
// and reused, instead of re-running gzipSync on every request for bytes that
// have not changed. Only a caller that passes `req` is compressed, which today is
// the static files: API responses go out as they are.
const send = (res, code, body, type='application/json', req, entry) => {
  const raw = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const accept = req && req.headers && req.headers['accept-encoding'] || '';
  if(buf.length>GZIP_MIN && accept.includes('gzip') && COMPRESSIBLE.has(type)){
    try{
      const gz = entry
        ? (entry.gz !== undefined ? entry.gz : (entry.gz = zlib.gzipSync(buf)))
        : zlib.gzipSync(buf);
      if(gz.length < buf.length){
        res.writeHead(code, { 'Content-Type': type, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding', 'Content-Length': gz.length });
        return res.end(gz);
      }
    }catch(e){}
  }
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length });
  res.end(buf);
};
// A map body has to be a JSON object. `m.id = id` on a number or null is
// silently ignored (or throws), and upsert() would then store the literal,
// which breaks the next list load on the client.
const isMapBody = (m) => !!m && typeof m === 'object' && !Array.isArray(m);
// Folder ids are made by the client and used in a URL path, so they are held to
// the same shape everything else here is: no separators, no traversal.
const isFolderBody = (f) => !!f && typeof f === 'object' && !Array.isArray(f);
const folderIdOk = (id) => /^[\w-]{1,64}$/.test(id);
// Chunks are kept as bytes and decoded once at the end: `str += chunk` decodes
// each chunk on its own, so any multi-byte character (emoji, Devanagari, CJK)
// that straddles a chunk boundary came out as two U+FFFD - silent corruption
// of every non-ASCII map bigger than one ~64 KB chunk.
//
// Over MAX_BODY the request is answered 413 rather than cut off. Destroying the
// socket mid-upload (as it once did) reached the browser as a network error, so
// the app said "can't reach the server" and retried the same map forever. The
// rest of the body is read and thrown away so the 413 can actually be delivered;
// only a body far past the limit (a client that is not going to stop) is cut.
const DRAIN_MAX = 64 * 1048576;
const tooLarge = () => { const e = new Error('map too large'); e.status = 413; return e; };
const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0, over = false;
  if (Number(req.headers['content-length']) > MAX_BODY + DRAIN_MAX) { reject(tooLarge()); return; }
  req.on('data', c => {
    size += c.length;
    if (over) { if (size > MAX_BODY + DRAIN_MAX) req.destroy(); return; }
    if (size > MAX_BODY) { over = true; chunks.length = 0; return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (over) { reject(tooLarge()); return; }
    const d = Buffer.concat(chunks).toString('utf8');
    try { resolve(d ? JSON.parse(d) : {}); }
    catch (e) { e.status = 400; reject(e); }   // the client's mistake, not a server error
  });
  req.on('error', reject);
});

// ---- static file cache ----------------------------------------------------
// app.js is ~670 KB and every page load re-reads it from disk. Keep file bytes
// in memory, invalidated by mtime so live edits during `node --watch` dev are
// still picked up. Client-facing Cache-Control headers are untouched, so the
// freshness semantics the service worker depends on don't change.
//
// The row also carries the gzipped bytes, filled in by send() the first time a
// client asks for them. Compressing on every request cost ~16 ms of blocking CPU
// per cold page load (app.js 11.9, styles.css 3.2, templates.js 0.6, index 0.2)
// - and gzipSync is synchronous, so on one thread that stalls every other
// request in flight. An mtime change replaces the row, so `gz` can never go
// stale against `data`.
const fileCache = new Map();
function fileEntry(full, stat) {
  const hit = fileCache.get(full);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit;
  if (fileCache.size >= 256) {
    // Remove the oldest entry to keep the cache bounded rather than flushing all.
    const oldestKey = fileCache.keys().next().value;
    if (oldestKey !== undefined) fileCache.delete(oldestKey);
  }
  const row = { mtimeMs: stat.mtimeMs, data: fs.readFileSync(full), gz: undefined };
  fileCache.set(full, row);
  return row;
}

// ---- who may talk to this server -----------------------------------------
// The server has no accounts, so three checks stand in front of it:
//
// Host: a page on another site can point its own domain at 127.0.0.1 (DNS
// rebinding) and then read this server as if it were same-origin. Its requests
// still carry that foreign name in Host, so only loopback names, IP literals
// (a rebinding attack needs a domain) and ALLOWED_HOSTS are answered.
//
// Origin: a page on another site can send a plain-text POST here without any
// preflight, and it used to create and overwrite maps. A write must come from
// this origin (Sec-Fetch-Site, or Origin when an older browser sends no
// Sec-Fetch-*). Non-browser clients send neither and are let through - the
// GPT importer and curl among them.
//
// ACCESS_TOKEN, when set: everything but /healthz needs it.
const hostName = (h) => {
  try { return new URL('http://' + h).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return null; }
};
function hostAllowed(req) {
  const h = req.headers.host;
  if (!h) return true;                     // HTTP/1.0 tools; every browser sends Host
  const name = hostName(h);
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost') || net.isIP(name)) return true;
  return ALLOWED_HOSTS.has('*') || ALLOWED_HOSTS.has(name);
}
function writeFromThisOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') return false;
  let o; try { o = new URL(origin); } catch { return false; }
  const own = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean)
    .map(h => String(h).split(',')[0].trim().toLowerCase());
  return own.includes(o.host.toLowerCase()) || ALLOWED_HOSTS.has(o.hostname.toLowerCase());
}
const TOKEN_COOKIE = 'mindspark_token';
const sameSecret = (a, b) => {
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
function hasToken(req) {
  const auth = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(auth) && sameSecret(auth.replace(/^Bearer\s+/i, ''), ACCESS_TOKEN)) return true;
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === TOKEN_COOKIE) {
      let v = part.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch { /* compare as sent */ }
      if (sameSecret(v, ACCESS_TOKEN)) return true;
    }
  }
  return false;
}
const deniedPage = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title>
  <style>body{font-family:system-ui;max-width:640px;margin:60px auto;padding:0 24px;line-height:1.6;color:#23201b}
  code{background:#f0ece3;padding:2px 6px;border-radius:5px}h1{color:#b8451f}</style><h1>${title}</h1>${body}`;
const wantsHtml = (req) => /text\/html/.test(req.headers.accept || '');

// ---- server --------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  // Baseline security headers on every response.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  // Defense-in-depth CSP. Permits everything the app actually uses (self,
  // inline styles, Google Fonts, data:/blob: images,
  // and the GitHub API for cloud mode) while blocking external script/exfil
  // origins, inline script and on*= handlers, framing, and plugins. Relax if you self-host extra integrations.
  //
  // This header only covers server mode. The static deployments can't send
  // headers, so the same policy is duplicated in public/index.html (<meta>) and
  // public/_headers - and test/csp.test.mjs fails if the three drift apart.
  // The only sanctioned difference: the static copies also allow the OAuth /
  // collab Worker origin, which server mode never contacts.
  res.setHeader('Content-Security-Policy', withExtraConnect([
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://avatars.githubusercontent.com https://icons.duckduckgo.com",
    "connect-src 'self' https://api.github.com https://codeberg.org https://gitea.com https://gitlab.com https://api.crossref.org https://api.anthropic.com https://api.openai.com https://openrouter.ai https://api.groq.com https://api.quotable.io https://zenquotes.io https://favqs.com https://dummyjson.com https://quoteslate.vercel.app https://stoic.tekloon.net https://type.fit https://api.freeapi.app https://words.dev-apis.com https://random-word-api.herokuapp.com https://random-words-api.vercel.app https://api.datamuse.com https://api.urbandictionary.com https://wordoftheday.freeapi.me https://api.wotd.site",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ')));

  // A request target like "//" is not a URL, and parsing it throws. Out here that
  // was an unhandled rejection, which ends the process: one bad request from
  // anyone who could reach the port, token or not, stopped the server.
  let url;
  try { url = new URL(req.url, 'http://x'); }
  catch { return send(res, 400, { error: 'bad request' }); }
  const p = url.pathname;

  try {
    // ----- access -----
    if (!hostAllowed(req)) {
      const name = hostName(req.headers.host) || req.headers.host;
      return wantsHtml(req)
        ? send(res, 403, deniedPage('Unknown host name', `<p>This MindSpark server does not answer to <code>${String(name).replace(/[<>&"]/g, '')}</code>.</p>
            <p>If that is your own domain (a reverse proxy, say), start the server with <code>ALLOWED_HOSTS=${String(name).replace(/[<>&"]/g, '')}</code>.</p>`), 'text/html')
        : send(res, 403, { error: 'host not allowed - set ALLOWED_HOSTS on the server' });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !writeFromThisOrigin(req)) {
      return send(res, 403, { error: 'cross-site write refused' });
    }
    // Pages and the API need the token; the app's own code, styles and icons are
    // public anyway, and a browser fetches some of them (the manifest) without
    // cookies, so gating those would only break installing the app.
    const gated = p.startsWith('/api/') || p.endsWith('/') || /\.html?$/i.test(p);
    if (ACCESS_TOKEN && gated) {
      const given = url.searchParams.get('token');
      if (given != null && req.method === 'GET') {
        if (!sameSecret(given, ACCESS_TOKEN)) {
          return send(res, 401, deniedPage('Wrong access token', '<p>Check the link the server printed when it started.</p>'), 'text/html');
        }
        // Remember it for this browser, then drop it from the address bar.
        url.searchParams.delete('token');
        const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? '; Secure' : '';
        res.writeHead(302, {
          'Set-Cookie': `${TOKEN_COOKIE}=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`,
          // Relative, so it lands right behind a reverse proxy at a sub-path, and
          // one path segment, so it can never become //other-site.
          'Location': './' + (url.pathname.split('/').pop() || '') + url.search,
          'Cache-Control': 'no-store',
        });
        return res.end();
      }
      // /api/import keeps its own IMPORT_TOKEN when that is set (a GPT action holds it).
      const importOwnToken = p === '/api/import' && process.env.IMPORT_TOKEN;
      if (!importOwnToken && !hasToken(req)) {
        res.setHeader('Cache-Control', 'no-store');
        return wantsHtml(req)
          ? send(res, 401, deniedPage('Access token needed', '<p>This MindSpark server is protected. Open the link the server printed when it started - it ends in <code>?token=…</code> - once in this browser.</p>'), 'text/html')
          : send(res, 401, { error: 'access token required' });
      }
    }

    // ----- API -----
    if (p === '/api/maps' && req.method === 'GET') return send(res, 200, Q.list.all());

    if (p === '/api/maps' && req.method === 'POST') {
      const m = await readBody(req);
      if (!isMapBody(m)) return send(res, 400, { error: 'body must be a JSON object' });
      if (typeof m.id !== 'string' || !folderIdOk(m.id)) return send(res, 400, { error: 'missing or unusable map id' });
      const cur = staleWrite(req, m.id);
      if (cur !== null) return revConflict(res, cur);
      const rev = upsert(m); res.setHeader('ETag', '"' + rev + '"');
      return send(res, 201, { ok: true, id: m.id, rev });
    }

    if (p === '/api/folders' && req.method === 'GET') return send(res, 200, Q.fAll.all());

    if (p === '/api/folders' && req.method === 'POST') {
      const f = await readBody(req);
      if (!isFolderBody(f)) return send(res, 400, { error: 'body must be a JSON object' });
      if (typeof f.id !== 'string' || !folderIdOk(f.id)) return send(res, 400, { error: 'missing or unusable folder id' });
      // A write names only what it changes: a rename sends `name`, a move sends
      // `parentId`, and a field left out keeps the stored value. Taking the whole
      // row instead let a rename from a tab with a stale view undo a move made in
      // another tab (folderPatched() in public/app.js is the client's half). No
      // await between this read and the write, so nothing lands in between.
      const stored = Q.fGet.get(f.id);
      const has = (k) => Object.prototype.hasOwnProperty.call(f, k);
      const moving = has('parentId') || !stored;
      let parentId = stored ? stored.parentId : null;
      if (moving) {
        const asked = (typeof f.parentId === 'string' && f.parentId) ? f.parentId : null;
        // Filing a folder inside itself is refused however it is spelled; a parent
        // that does not exist (deleted on another tab, a stale view) is not an error,
        // and the folder lands at the top level, which is where it would be drawn.
        if (asked === f.id) return send(res, 400, { error: 'a folder cannot be filed inside itself' });
        parentId = (asked && Q.fGet.get(asked)) ? asked : null;
        const moveError = folderMoveError(f.id, parentId);
        if (moveError) return send(res, 400, { error: moveError });
      }
      const named = has('name') && typeof f.name === 'string' && f.name.trim();
      const name = named ? f.name.trim().slice(0, 200) : (stored && !has('name') ? stored.name : 'Folder');
      const updated = Number.isFinite(f.updated) ? Math.round(f.updated) : Date.now();
      upsertFolder({ id: f.id, name, parentId, updated });
      return send(res, 201, { ok: true, id: f.id });
    }

    const folderMatch = p.match(/^\/api\/folders\/([\w-]+)$/);
    if (folderMatch) {
      if (req.method === 'DELETE') {
        const r = deleteFolder(folderMatch[1], url.searchParams.get('deleteMaps') === '1');
        if (!r) return send(res, 404, { error: 'not found' });
        return send(res, 200, { ok: true, ...r });
      }
    }

    if (p === '/api/import' && req.method === 'POST') {
      if (process.env.IMPORT_TOKEN && !sameSecret(req.headers.authorization || '', 'Bearer ' + process.env.IMPORT_TOKEN))
        return send(res, 401, { error: 'unauthorized' });
      const spec = await readBody(req);
      let m;
      try { m = buildMapFromSpec(spec); }
      catch (e) { return send(res, 400, { error: String(e && e.message || e) }); }
      upsert(m);
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
      return send(res, 201, { id: m.id, url: `${proto}://${host}/?map=${m.id}` });
    }

    const idMatch = p.match(/^\/api\/maps\/([\w-]+)$/);
    if (idMatch) {
      const id = idMatch[1];
      if (req.method === 'GET') {
        const row = Q.get.get(id);
        if (!row) return send(res, 404, { error: 'not found' });
        res.setHeader('ETag', '"' + row.rev + '"');
        return send(res, 200, row.data, 'application/json');
      }
      if (req.method === 'PUT') {
        const m = await readBody(req);
        if (!isMapBody(m)) return send(res, 400, { error: 'body must be a JSON object' });
        const cur = staleWrite(req, id);
        if (cur !== null) return revConflict(res, cur);
        m.id = id; const rev = upsert(m);
        res.setHeader('ETag', '"' + rev + '"');
        return send(res, 200, { ok: true, id, rev });
      }
      if (req.method === 'DELETE') { inTransaction(() => dropMaps([id])); res.writeHead(204); return res.end(); }
    }

    // ----- version history -----
    const vListMatch = p.match(/^\/api\/maps\/([\w-]+)\/versions$/);
    if (vListMatch && req.method === 'GET') {
      return send(res, 200, Q.vList.all(vListMatch[1]).map(r => ({ ts: r.ts })));
    }
    const vGetMatch = p.match(/^\/api\/maps\/([\w-]+)\/versions\/(\d+)$/);
    if (vGetMatch && req.method === 'GET') {
      const row = Q.vGet.get(vGetMatch[1], Number(vGetMatch[2]));
      return row ? send(res, 200, unpackVersionData(row.data), 'application/json') : send(res, 404, { error: 'not found' });
    }

    if (p === '/healthz') return send(res, 200, { ok: true });

    // ----- static files -----
    let file = p === '/' ? '/index.html' : p;
    const full = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    // Prefix check with a trailing separator so a sibling directory like
    // "<PUBLIC>-evil" can never satisfy the check (defense in depth).
    if (full === PUBLIC || full.startsWith(PUBLIC + path.sep)) {
      let st = null;
      try { st = fs.statSync(full); } catch (e) { /* falls through to 404 */ }
      if (st && st.isFile()) {
        const entry = fileEntry(full, st);
        // The page's own <meta> policy gets the same extra origins as the header.
        const rewritten = EXTRA_CONNECT && path.extname(full) === '.html';
        if (rewritten && entry.html === undefined) {
          entry.html = Buffer.from(withExtraConnectHtml(entry.data.toString('utf8')));
        }
        const body = rewritten ? entry.html : entry.data;
        // `no-cache` still forces a round trip before anything is reused, which
        // is the invariant sw.js is built around: app.js and styles.css keep
        // their URLs forever, so a client must never serve an old build off its
        // own shelf. `no-store` went further and forbade keeping the bytes at
        // all, which made that round trip a full re-download of ~360 KB
        // gzipped on every single load. With a validator the same round trip
        // answers 304 and sends nothing, so freshness is unchanged and only
        // the bytes go away. Weak, because the gzipped and identity encodings
        // of one file are the same thing semantically and share the tag.
        const key = rewritten ? 'htmlEtag' : 'etag';
        if (entry[key] === undefined) {
          entry[key] = 'W/"' + crypto.createHash('sha1').update(body).digest('base64url') + '"';
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('ETag', entry[key]);
        if (req.headers['if-none-match'] === entry[key]) {
          res.writeHead(304);
          return res.end();
        }
        if (rewritten) return send(res, 200, body, MIME['.html'], req, entry.htmlCache || (entry.htmlCache = {}));
        return send(res, 200, body, MIME[path.extname(full)] || 'application/octet-stream', req, entry);
      }
    }

    // If the frontend itself is missing, explain it instead of a cryptic 404.
    if (!fs.existsSync(path.join(PUBLIC, 'index.html'))) {
      return send(res, 500, `<!doctype html><meta charset=utf-8>
        <style>body{font-family:system-ui;max-width:640px;margin:60px auto;padding:0 24px;line-height:1.6;color:#23201b}
        code{background:#f0ece3;padding:2px 6px;border-radius:5px}h1{color:#b8451f}</style>
        <h1>Frontend files not found</h1>
        <p>The server is running, but it can't find the <code>public/</code> folder with the app's files.</p>
        <p>It looked here:<br><code>${PUBLIC}</code></p>
        <p><b>Fix:</b> make sure a <code>public</code> folder (containing <code>index.html</code>,
        <code>app.js</code>, <code>styles.css</code>) sits right next to <code>server.js</code>,
        then run <code>node server.js</code> again from that folder. Re-extracting the zip usually resolves it.</p>`,
        'text/html');
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    const status = (e && e.status) || 500;
    if (status === 413) res.setHeader('Connection', 'close');
    send(res, status, status === 413 ? { error: 'map too large', limitBytes: MAX_BODY } : { error: String(e && e.message || e) });
  }
});

// A port already in use used to crash with a raw stack trace (and the desktop
// launcher had already told the browser to open). Say what happened instead.
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use - is MindSpark already running?`);
    console.error(`  Open http://localhost:${PORT}, or start on another port: PORT=3001 node server.js\n`);
    process.exit(1);
  }
  throw e;
});
// The launcher waits for 'listening' before it opens a browser.
module.exports = server;

const LOOPBACK = HOST === 'localhost' || /^127\./.test(HOST) || HOST === '::1';
server.listen(PORT, HOST, () => {
  const shown = LOOPBACK ? 'localhost' : (HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST);
  console.log(`\n  MindSpark running → http://${shown}:${PORT}${ACCESS_TOKEN ? '/?token=' + encodeURIComponent(ACCESS_TOKEN) : ''}`);
  console.log(`  Listening on      → ${HOST}:${PORT}${LOOPBACK ? '  (this computer only)' : ''}`);
  if (!LOOPBACK && !ACCESS_TOKEN) {
    console.log(`\n  ⚠  Reachable from other machines with no ACCESS_TOKEN: anyone who can reach`);
    console.log(`     this port can read and change every map. Set ACCESS_TOKEN, or HOST=127.0.0.1.`);
  }
  console.log(`  Database          → ${DB_PATH}`);
  const ok = fs.existsSync(path.join(PUBLIC, 'index.html'));
  console.log(`  Frontend          → ${PUBLIC}  ${ok ? '✓ found' : '✗ NOT FOUND'}`);
  if (!ok) {
    console.log(`\n  ⚠  public/index.html was not found at the path above.`);
    console.log(`     Make sure the "public" folder is next to server.js, then restart.`);
  }
  console.log(`  (zero dependencies - Node built-in HTTP + SQLite)\n`);
});
