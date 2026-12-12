// Shared harness for tests that drive the real CloudStore. It lifts the shipped
// store (and the forge registry it reads) out of public/app.js with the browser
// globals it touches, then answers its traffic from a stub forge. Rule 4 is why
// this reads the source rather than reimplementing the store: a test that copies
// the code it tests passes after the copy has drifted.
//
// The stub is GitLab by choice. Its commits endpoint applies a batch atomically
// and refuses a stale lock, which is what "this operation is one commit, or
// nothing" has to be proven against.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const APP = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');

// CloudStore can't be lifted with extractConst: its initialiser reads FORGES,
// so the registry has to be in scope. Take the whole slice from the registry to
// the end of the store and evaluate it with the browser globals it touches.
export function loadStore(fetchImpl, store = new Map()) {
  const start = APP.indexOf('const FORGES = {');
  const end = APP.indexOf('\nlet Store;', start);
  assert.ok(start !== -1 && end > start, 'FORGES..CloudStore block not found in app.js');

  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
    key: i => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };
  // No <meta> CSP in the stub, which is the "can't tell - let it try" branch of
  // cspAllowsInstance(); the CSP itself is covered by test/csp.test.mjs.
  const document = { querySelector: () => null };
  const location = { href: 'https://app.example/', origin: 'https://app.example', hostname: 'app.example' };

  const factory = new Function('fetch', 'localStorage', 'document', 'location',
    `${APP.slice(start, end)}\nreturn { FORGES, CloudStore };`);
  return factory(fetchImpl, localStorage, document, location);
}

/** Minimal Response: CloudStore uses ok/status/headers/json/text, and clone() for the branch read. */
export function res(status, body, headers = {}) {
  const r = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => headers[Object.keys(headers).find(h => h.toLowerCase() === k.toLowerCase())] ?? null },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body ?? '')),
  };
  r.clone = () => res(status, body, headers);
  return r;
}

/** Records every request, and answers from the first matching route. */
export function net(routes) {
  const log = [];
  const fetchImpl = async (url, opt = {}) => {
    const method = opt.method || 'GET';
    let body = null;
    if (opt.body) { try { body = JSON.parse(opt.body); } catch { body = Object.fromEntries(new URLSearchParams(opt.body)); } }
    log.push({ method, url, body, headers: opt.headers || {} });
    for (const [match, reply] of routes) {
      if (match(method, url)) return reply(method, url, body);
    }
    return res(404, {});
  };
  return { log, fetchImpl };
}

export const b64 = s => Buffer.from(s, 'utf8').toString('base64');
export const only = (log, pred) => log.filter(pred);

// One project, on a NON-default-looking branch, to prove the branch is read
// from the project rather than assumed to be main.
export const PROJECT = 'https://gitlab.com/api/v4/projects/ada%2Fmindspark-maps';
export const FILES = PROJECT + '/repository/files';
export const COMMITS = PROJECT + '/repository/commits';

// A stub GitLab: files plus the last commit that touched each of them, and a
// commits endpoint that applies actions atomically and answers a new id.
// `state.interpose` runs once, just before the next commit is judged, and
// refuses that commit the way GitLab does when a last_commit_id is stale, so
// the merge-and-retry path can be driven.
export function gitlabNet(existing = {}) {
  const last = {}; for (const p of Object.keys(existing)) last[p] = 'C0';
  let n = 0;
  const state = { existing, last, interpose: null };
  const nn = net([
    [(m, u) => u === 'https://gitlab.com/api/v4/user',
      () => res(200, { id: 3, username: 'ada', name: 'Ada L', avatar_url: 'https://x/a.png' })],
    [(m, u) => u === PROJECT,
      () => res(200, { id: 42, default_branch: 'trunk' })],
    [(m, u) => m === 'GET' && u.startsWith(FILES),
      (m, u) => {
        const path = decodeURIComponent(u.slice(FILES.length + 1).split('?')[0]);
        if (!(path in existing)) return res(404, {});
        return res(200, { file_path: path, content: b64(existing[path]), blob_id: 'B-' + path, last_commit_id: last[path], ref: 'trunk' });
      }],
    [(m, u) => m === 'POST' && u === COMMITS,
      (m, u, body) => {
        if (state.interpose) { const f = state.interpose; state.interpose = null; f(); return res(400, { message: 'A file has changed since you started editing it' }); }
        for (const a of body.actions) {
          if (a.action === 'delete') { if (!(a.file_path in existing)) return res(400, { message: "A file with this name doesn't exist" }); delete existing[a.file_path]; delete last[a.file_path]; continue; }
          if (a.action === 'create' && a.file_path in existing) return res(400, { message: 'A file with this name already exists' });
          if (a.action === 'update' && !(a.file_path in existing)) return res(400, { message: "A file with this name doesn't exist" });
          if (a.last_commit_id && a.last_commit_id !== last[a.file_path]) return res(400, { message: 'A file has changed since you started editing it' });
          existing[a.file_path] = Buffer.from(a.content, 'base64').toString('utf8');
        }
        const id = 'CM' + (++n);
        for (const a of body.actions) if (a.action !== 'delete') last[a.file_path] = id;
        return res(201, { id, short_id: id, committed_date: '2024-05-01T10:00:00Z' });
      }],
    [(m, u) => u.startsWith(COMMITS + '?'),
      () => res(200, [{ id: 'C1', created_at: '2024-05-01T10:00:00Z', title: 't', message: 'MindSpark: update' }])],
    // Paged as GitLab pages it: per_page entries, X-Next-Page empty on the last.
    [(m, u) => u.startsWith(PROJECT + '/repository/tree'),
      (m, u) => {
        const q = new URL(u).searchParams, per = Number(q.get('per_page')) || 20, page = Number(q.get('page')) || 1;
        const all = Object.keys(existing).filter(p => p.startsWith('maps/')).map(p => ({ type: 'blob', name: p.slice(5) }));
        return res(200, all.slice((page - 1) * per, page * per), { 'X-Next-Page': page * per < all.length ? String(page + 1) : '' });
      }],
  ]);
  return { ...nn, state };
}

/** Saves and deletes, as opposed to reads. */
export const commits = log => only(log, c => c.method === 'POST' && c.url === COMMITS);
export const fileWrites = log => only(log, c => c.method !== 'GET' && c.url.startsWith(FILES));

/** The actions of the one commit in `log`, keyed by file path. */
export const actionsByPath = (body) => Object.fromEntries(body.actions.map(a => [a.file_path, a]));
/** A committed file's text, decoded from the base64 the stub stores. */
export const committed = (body, path) => {
  const a = actionsByPath(body)[path];
  assert.ok(a, path + ' must be in the commit');
  return JSON.parse(Buffer.from(a.content, 'base64').toString('utf8'));
};
