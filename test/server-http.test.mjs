// Boots the real server.js (zero dependencies: node:http + node:sqlite) on a
// free port with a throwaway database and talks to it over HTTP. Covers what
// CI asserts by curl - the shell, app code and API all answer 200 - plus the
// map API round trip and the body check: a PUT whose body was not a JSON
// object used to be stored as the literal, which broke the next list load.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let proc, base, dir, port, stdout = '';

// A port nothing holds. A random one was sometimes taken; that server exited at once.
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});
// Ends a server. One that has exited already will not say so again, and waiting
// for that hung the whole run.
const stop = p => (p.exitCode !== null || p.signalCode !== null) ? Promise.resolve()
  : new Promise(r => { p.once('exit', r); p.kill(); });

async function waitFor(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not come up: ' + url);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mindspark-test-'));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  // A one-second version window, so the history tests can let it pass.
  const env = { ...process.env, PORT: String(port), DB_PATH: join(dir, 'test.db'), MAX_BODY_MB: '1', VERSION_WINDOW_SECONDS: '1' };
  for (const k of ['HOST', 'ACCESS_TOKEN', 'ALLOWED_HOSTS', 'IMPORT_TOKEN']) delete env[k];
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server.js')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', c => { stdout += c; });
  await waitFor(base + '/healthz');
});

after(async () => {
  if (proc) { await stop(proc); }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const json = (method, path, body) => fetch(base + path, {
  method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});

describe('self-hosted server', () => {
  test('serves the shell, the app code and the API (what CI checks with curl)', async () => {
    for (const p of ['/', '/app.js', '/styles.css', '/api/maps']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
    }
    assert.equal((await fetch(base + '/healthz')).status, 200);
  });

  // fetch() cannot send this target, so it goes out as raw bytes.
  test('a request target that is not a URL is a 400, not the end of the server', async () => {
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
      let out = ''; s.on('data', c => { out += c; }); s.on('close', () => resolve(out)); s.on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 400 /);
    assert.equal((await fetch(base + '/healthz')).status, 200, 'still up');
  });

  // Static assets used to go out as `no-store`, which forbade the browser from
  // keeping the bytes at all, so every load re-downloaded ~360 KB gzipped. The
  // freshness rule sw.js depends on is only that a client must never SERVE an
  // old build without asking - app.js and styles.css keep their URLs forever -
  // and `no-cache` plus a validator keeps exactly that while making the ask
  // cost nothing.
  describe('static assets revalidate instead of re-downloading', () => {
    test('every asset carries a validator and is never stored blind', async () => {
      for (const p of ['/', '/app.js', '/styles.css', '/sw.js']) {
        const r = await fetch(base + p);
        assert.equal(r.status, 200, p);
        const cc = r.headers.get('cache-control') || '';
        assert.match(cc, /no-cache/, `${p} must still force a round trip`);
        assert.doesNotMatch(cc, /no-store/, `${p} must be allowed to keep the bytes between round trips`);
        assert.ok(r.headers.get('etag'), `${p} has no ETag, so the round trip cannot answer 304`);
      }
    });

    test('a matching If-None-Match answers 304 with no body', async () => {
      const first = await fetch(base + '/app.js');
      const etag = first.headers.get('etag');
      const again = await fetch(base + '/app.js', { headers: { 'If-None-Match': etag } });
      assert.equal(again.status, 304);
      assert.equal(again.headers.get('etag'), etag, 'the 304 must re-state the validator');
      assert.equal((await again.text()).length, 0, 'a 304 must not carry a body');
    });

    test('a stale validator is answered with the new bytes', async () => {
      const r = await fetch(base + '/app.js', { headers: { 'If-None-Match': 'W/"not-the-current-build"' } });
      assert.equal(r.status, 200);
      assert.ok((await r.text()).length > 1000, 'a miss must send the file');
    });

    test('two different files never share a validator', async () => {
      const [a, b] = await Promise.all([fetch(base + '/app.js'), fetch(base + '/styles.css')]);
      assert.notEqual(a.headers.get('etag'), b.headers.get('etag'));
    });
  });

  test('a map round-trips through PUT, GET, list and DELETE', async () => {
    const m = { title: 'Round trip', color: '#3a6ea5', rootId: 'r', nodes: { r: { id: 'r', text: 'R', parent: null } }, links: [] };
    assert.equal((await json('PUT', '/api/maps/t1', m)).status, 200);
    const got = await (await fetch(base + '/api/maps/t1')).json();
    assert.equal(got.title, 'Round trip');
    assert.equal(got.id, 't1', 'the URL id wins');
    const list = await (await fetch(base + '/api/maps')).json();
    assert.ok(list.some(x => x.id === 't1' && x.color === '#3a6ea5'));
    assert.equal((await fetch(base + '/api/maps/t1', { method: 'DELETE' })).status, 204);
    assert.equal((await fetch(base + '/api/maps/t1')).status, 404);
  });

  test('a body that is not a JSON object is rejected instead of stored', async () => {
    for (const body of [5, null, 'text', [1, 2]]) {
      const r = await json('PUT', '/api/maps/bad', body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal((await json('POST', '/api/maps', 7)).status, 400);
    assert.equal((await fetch(base + '/api/maps/bad')).status, 404, 'nothing was stored');
  });

  test('POST without an id is still a 400', async () => {
    assert.equal((await json('POST', '/api/maps', { title: 'no id' })).status, 400);
  });

  test('static files never escape the public folder', async () => {
    const r = await fetch(base + '/../server.js');
    assert.notEqual(r.status, 200);
    assert.notEqual((await fetch(base + '/%2e%2e/server.js')).status, 200);
  });
});

// A custom LLM provider lives on an origin the shipped Content-Security-Policy
// does not list. A self-hoster allows it with EXTRA_CONNECT_SRC, and it has to
// reach BOTH policies the browser enforces: the response header and the <meta>
// tag inside index.html (the browser applies the intersection, so a header
// alone would leave the meta blocking the request). Appended, never replaced.
describe('EXTRA_CONNECT_SRC', () => {
  let p2, base2, dir2;
  before(async () => {
    dir2 = mkdtempSync(join(tmpdir(), 'mindspark-csp-'));
    const port = await freePort();
    base2 = `http://127.0.0.1:${port}`;
    p2 = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: String(port), DB_PATH: join(dir2, 'test.db'), EXTRA_CONNECT_SRC: 'http://localhost:11434 https://api.mistral.ai junk-not-an-origin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitFor(base2 + '/healthz');
  });
  after(async () => {
    if (p2) { await stop(p2); }
    try { rmSync(dir2, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('the header and the served meta tag both gain the origins; malformed entries are ignored', async () => {
    const r = await fetch(base2 + '/');
    const header = r.headers.get('content-security-policy');
    const html = await r.text();
    const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
    for (const policy of [header, meta]) {
      const connect = policy.match(/connect-src ([^;]+)/)[1];
      assert.match(connect, /https:\/\/api\.github\.com/, 'the shipped list is still there');
      assert.match(connect, /http:\/\/localhost:11434/);
      assert.match(connect, /https:\/\/api\.mistral\.ai/);
      assert.doesNotMatch(connect, /junk/);
    }
    assert.equal((header.match(/connect-src/g) || []).length, 1);
    const js = await (await fetch(base2 + '/app.js')).text();
    assert.equal(js, readFileSync(join(ROOT, 'public', 'app.js'), 'utf8'), 'only the HTML is rewritten; scripts are served byte for byte');
  });
});

// readBody() used to build the body with `str += chunk`, decoding each network
// chunk on its own, so a multi-byte character split across a chunk boundary
// came back as two U+FFFD. Every map over one chunk (~64 KB) with emoji or
// non-Latin text was silently corrupted on save.
describe('self-hosted server - request bodies', () => {
  test('a large non-ASCII map round-trips byte for byte', async () => {
    const text = '😀 नमस्ते 你好 '.repeat(12000);   // ~250 KB, many chunk boundaries
    const put = await json('PUT', '/api/maps/utf8big', { title: 'Ünïcödé ✓', nodes: { r: { id: 'r', text } } });
    assert.equal(put.status, 200);
    const got = await (await fetch(base + '/api/maps/utf8big')).json();
    assert.equal(got.nodes.r.text.includes('�'), false, 'replacement characters crept in');
    assert.equal(got.nodes.r.text, text);
    assert.equal(got.title, 'Ünïcödé ✓');
  });

  test('malformed JSON is the client\'s error (400), not a server error', async () => {
    const r = await fetch(base + '/api/maps/badjson', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"id":' });
    assert.equal(r.status, 400);
  });

  // Over the limit the server used to destroy the socket mid-upload, which the
  // browser reported as a network error: the app said "can't reach the server"
  // and the map could never be saved again. It is now an answer the app can read.
  test('an oversized body is answered 413 with the limit, not cut off', async () => {
    const big = { id: 'huge', title: 'big', blob: 'x'.repeat(1.5 * 1048576) };
    const r = await json('PUT', '/api/maps/huge', big);
    assert.equal(r.status, 413);
    assert.deepEqual(await r.json(), { error: 'map too large', limitBytes: 1048576 });
    assert.equal((await fetch(base + '/api/maps/huge')).status, 404, 'nothing was stored');
    assert.equal((await json('PUT', '/api/maps/small', { title: 'fine' })).status, 200, 'the server carries on');
  });
});

// server.js carries its own buildMapFromSpec (it is CommonJS and ships inside
// the pkg binary; the Worker's copy is ESM). The server's copy had fallen
// behind: imports through a self-hosted server dropped list/format/task/marker
// fields, citation.source, root-branch balancing and layoutConfig. Pin the two
// to the same output.
describe('self-hosted server - /api/import matches the Worker', () => {
  test('the same spec produces the same nodes, links and layout knobs', async () => {
    const { buildMapFromSpec } = await import('../worker/import-core.js');
    const spec = {
      title: 'Parity', color: '#3a6ea5',
      nodes: [
        { id: 'r', text: 'Root', parent: null },
        { id: 'a', text: 'A', parent: 'r', listType: 'ul', bold: true, italic: true, highlight: true },
        { id: 'b', text: 'B', parent: 'r', align: 'right', task: 'done', marker: '  ⭐  ', tag: 7 },
        { id: 'c', text: 'C', parent: 'r', collapsed: true, notes: 'n',
          citation: { authors: ['X', 'Y'], year: 2020, title: 'T', source: 'Nature', doi: '10.1/x' } },
        { id: 'd', text: 'D', parent: 'b', citation: { arxiv: '2101.00001' } },
        { id: 'e', text: 'E', parent: 'r', task: 'nope', marker: 'too long', listType: 'x' },
      ],
      links: [{ from: 'a', to: 'd', label: 'rel' }, { from: 'a', to: 'missing' }],
      layoutConfig: { timeline: { gap: 9999, stem: -5, indent: 12.4, alternate: true, start: 'below' } },
    };
    const r = await json('POST', '/api/import', spec);
    assert.equal(r.status, 201);
    const { id } = await r.json();
    const saved = await (await fetch(base + '/api/maps/' + id)).json();
    const worker = buildMapFromSpec(spec);
    assert.deepEqual(saved.nodes, worker.nodes);
    assert.deepEqual(saved.links, worker.links);
    assert.deepEqual(saved.layoutConfig, worker.layoutConfig);
    assert.equal(saved.rootId, worker.rootId);
    assert.equal(saved.title, worker.title);
    assert.equal(saved.color, worker.color);
    // server-only bookkeeping is unchanged
    assert.equal(saved._import, true);
    assert.equal(saved.titleAuto, false);
    assert.equal(typeof saved.updated, 'number');
  });
});

// A port already in use used to crash with a raw stack trace. It now exits 1 and
// says what happened.
describe('self-hosted server - startup', () => {
  test('a busy port gives a readable error and exit code 1', async () => {
    const port = new URL(base).port;
    const second = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: port, DB_PATH: join(dir, 'second.db') }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = ''; second.stderr.on('data', d => { err += d; });
    const code = await new Promise(r => second.once('exit', r));
    assert.equal(code, 1);
    assert.match(err, /already in use/);
  });
});

// Autosave runs after every short pause in editing, and a version per save let the
// 50-version cap cover only the last few minutes. Saves within a minute of the
// newest version now refine it; a later save starts a new one.
describe('self-hosted server - version history', () => {
  const put = (id, updated, text) => json('PUT', '/api/maps/' + id, { title: 'V', updated, nodes: { r: { id: 'r', text } } });
  const list = async id => (await (await fetch(base + '/api/maps/' + id + '/versions')).json());
  const versions = async id => (await list(id)).length;
  const windowPasses = () => new Promise(r => setTimeout(r, 1100));   // VERSION_WINDOW_SECONDS=1 above
  test('saves inside the window share one version, holding the latest content', async () => {
    const t0 = Date.now();
    await put('vh1', t0, 'one');
    await put('vh1', t0 + 10_000, 'two');
    await put('vh1', t0 + 20_000, 'three');
    assert.equal(await versions('vh1'), 1);
    const v = await (await fetch(base + '/api/maps/vh1/versions/' + (await list('vh1'))[0].ts)).json();
    assert.equal(v.nodes.r.text, 'three');
  });
  test('a save after the window starts a new version', async () => {
    await put('vh2', Date.now(), 'one');
    await windowPasses();
    await put('vh2', Date.now(), 'two');
    await windowPasses();
    await put('vh2', Date.now(), 'three');
    assert.equal(await versions('vh2'), 3);
  });
  // Versions used to be stamped with the client's `updated`. After one save
  // from a device whose clock ran an hour ahead, every save from a correct
  // device looked older than that version, kept refining it, and history
  // stopped growing for that hour (#87).
  test('a device with a fast clock does not freeze the history of the others', async () => {
    const before = Date.now();
    await put('vh3', before + 3_600_000, 'from the fast device');
    await windowPasses();
    await put('vh3', Date.now(), 'from a correct device');
    await windowPasses();
    await put('vh3', Date.now(), 'and again');
    const l = await list('vh3');
    assert.equal(l.length, 3);
    for (const { ts } of l) assert.ok(ts >= before && ts <= Date.now(), 'stamped by the server, not the client: ' + ts);
    const newest = await (await fetch(base + '/api/maps/vh3/versions/' + l[0].ts)).json();
    assert.equal(newest.nodes.r.text, 'and again');
  });
  test('a version an older server stamped in the future is left alone, not refined', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    await put('vh4', Date.now(), 'one');
    const future = Date.now() + 3_600_000;
    const db = new DatabaseSync(join(dir, 'test.db'));
    try { db.prepare('INSERT INTO map_versions (id,ts,data) VALUES (?,?,?)').run('vh4', future, '{"legacy":true}'); }
    finally { db.close(); }
    await windowPasses();
    await put('vh4', Date.now(), 'two');
    const l = await list('vh4');
    assert.equal(l.length, 3, 'a new version, beside the future-dated one');
    const legacy = await (await fetch(base + '/api/maps/vh4/versions/' + future)).json();
    assert.deepEqual(legacy, { legacy: true });
  });
});

// The server has no accounts. It used to listen on every interface and take
// writes from any web page: a cross-site text/plain POST created a map, and a
// page that pointed its own domain at 127.0.0.1 (DNS rebinding) could read them.
const raw = (path, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
    let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
  });
  req.on('error', reject);
  if (body) req.write(body);
  req.end();
});

describe('self-hosted server - who may talk to it', () => {
  test('it listens on this machine only unless HOST says otherwise', () => {
    assert.match(stdout, /Listening on\s+→ 127\.0\.0\.1:\d+\s+\(this computer only\)/);
  });

  test('a cross-site write is refused, whichever header gives it away', async () => {
    const map = JSON.stringify({ id: 'csrf1', title: 'from another site' });
    for (const headers of [
      { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'cross-site' },
      { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'same-site' },
      { 'Content-Type': 'application/json', Origin: 'null' },
    ]) {
      const r = await fetch(base + '/api/maps', { method: 'POST', headers, body: map });
      assert.equal(r.status, 403, JSON.stringify(headers));
    }
    for (const method of ['PUT', 'DELETE']) {
      const r = await fetch(base + '/api/maps/csrf1', { method, headers: { Origin: 'https://evil.example' }, body: method === 'PUT' ? map : undefined });
      assert.equal(r.status, 403, method);
    }
    assert.equal((await fetch(base + '/api/maps/csrf1')).status, 404, 'nothing was written');
  });

  test('the app itself, and clients that are not browsers, can still write', async () => {
    const body = JSON.stringify({ title: 'ok' });
    for (const headers of [
      { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', Origin: base },
      { 'Content-Type': 'application/json', Origin: base },          // a browser without Sec-Fetch-*
      { 'Content-Type': 'application/json' },                        // curl, the GPT importer
    ]) {
      const r = await fetch(base + '/api/maps/own', { method: 'PUT', headers, body });
      assert.equal(r.status, 200, JSON.stringify(headers));
    }
  });

  test('a request naming a foreign host is refused (DNS rebinding)', async () => {
    const r = await raw('/api/maps', { Host: `evil.example:${port}` });
    assert.equal(r.status, 403);
    const page = await raw('/', { Host: `evil.example:${port}`, Accept: 'text/html' });
    assert.equal(page.status, 403);
    assert.match(page.body, /ALLOWED_HOSTS=evil\.example/, 'the page says how to allow a real domain');
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `192.168.1.20:${port}`, `[::1]:${port}`]) {
      assert.equal((await raw('/api/maps', { Host: host })).status, 200, host);
    }
  });
});

describe('ACCESS_TOKEN', () => {
  let p3, base3, dir3, port3;
  const raw3 = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: port3, path, headers }, res => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
  });
  before(async () => {
    dir3 = mkdtempSync(join(tmpdir(), 'mindspark-token-'));
    port3 = await freePort();
    base3 = `http://127.0.0.1:${port3}`;
    p3 = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server.js')], {
      env: { ...process.env, PORT: String(port3), DB_PATH: join(dir3, 'test.db'), ACCESS_TOKEN: 's3cret', ALLOWED_HOSTS: 'maps.example.com' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitFor(base3 + '/healthz');
  });
  after(async () => {
    if (p3) { await stop(p3); }
    try { rmSync(dir3, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test('pages and the API need it; the health probe and public assets do not', async () => {
    const page = await fetch(base3 + '/', { headers: { Accept: 'text/html' } });
    assert.equal(page.status, 401);
    assert.match(await page.text(), /\?token=/);
    assert.equal((await fetch(base3 + '/api/maps')).status, 401);
    assert.equal((await fetch(base3 + '/healthz')).status, 200);
    for (const p of ['/app.js', '/styles.css', '/manifest.webmanifest']) assert.equal((await fetch(base3 + p)).status, 200, p);
  });

  test('opening /?token= once sets a cookie and cleans the address', async () => {
    assert.equal((await fetch(base3 + '/?token=wrong', { redirect: 'manual' })).status, 401);
    const r = await fetch(base3 + '/?token=s3cret', { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), './');
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /^mindspark_token=s3cret;/);
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
    const jar = cookie.split(';')[0];
    assert.equal((await fetch(base3 + '/api/maps', { headers: { Cookie: jar } })).status, 200);
    assert.equal((await fetch(base3 + '/', { headers: { Cookie: jar } })).status, 200);
    assert.equal((await fetch(base3 + '/api/maps', { headers: { Cookie: 'mindspark_token=nope' } })).status, 401);
  });

  test('scripts can send it as a bearer token', async () => {
    assert.equal((await fetch(base3 + '/api/maps', { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
    assert.equal((await fetch(base3 + '/api/maps', { headers: { Authorization: 'Bearer nope' } })).status, 401);
  });

  test('ALLOWED_HOSTS admits a reverse proxy domain', async () => {
    assert.equal((await raw3('/healthz', { Host: 'maps.example.com' })).statusCode, 200);
    assert.equal((await raw3('/healthz', { Host: 'other.example.com' })).statusCode, 403);
  });
});

// Two tabs, or two people on one server, used to overwrite each other's saves
// without a word. Every map now has a revision; a save names the one it last
// saw (If-Match) and gets 409 if the map changed since. A save that names none
// (an older client, a script, /api/import) works as it always did.
describe('self-hosted server - save conflicts', () => {
  const put = (id, body, rev) => fetch(base + '/api/maps/' + id, {
    method: 'PUT', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(rev == null ? {} : { 'If-Match': '"' + rev + '"' }) },
  });
  const map = text => ({ title: 'C', nodes: { r: { id: 'r', text, parent: null } }, rootId: 'r' });
  const etag = r => Number(/(\d+)/.exec(r.headers.get('etag'))[1]);

  test('GET and PUT report the revision, and each write bumps it', async () => {
    const r1 = await put('rev1', map('a'));
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.rev, 1);
    assert.equal(etag(r1), 1);
    assert.equal(etag(await fetch(base + '/api/maps/rev1')), 1);
    assert.equal((await (await put('rev1', map('b'), 1)).json()).rev, 2);
  });

  test('a save from a tab that missed a change is refused with the current revision', async () => {
    await put('rev2', map('a'));                                   // rev 1: both tabs read this
    assert.equal((await put('rev2', map('tab A'), 1)).status, 200); // rev 2
    const stale = await put('rev2', map('tab B'), 1);
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: 'conflict', rev: 2 });
    const kept = await (await fetch(base + '/api/maps/rev2')).json();
    assert.equal(kept.nodes.r.text, 'tab A', 'the other tab\'s change survives');
    // Having seen the conflict, tab B may overwrite deliberately with the new revision.
    assert.equal((await put('rev2', map('tab B'), 2)).status, 200);
  });

  test('POST honours If-Match too, so it is no way around the check', async () => {
    await put('rev3', map('a'));
    await put('rev3', map('b'), 1);
    const r = await fetch(base + '/api/maps', { method: 'POST', body: JSON.stringify({ id: 'rev3', ...map('c') }),
      headers: { 'Content-Type': 'application/json', 'If-Match': '"1"' } });
    assert.equal(r.status, 409);
  });

  test('a save without If-Match, or of a map deleted meanwhile, goes through as before', async () => {
    await put('rev4', map('a'));
    await put('rev4', map('b'), 1);
    assert.equal((await put('rev4', map('no header'))).status, 200);
    await fetch(base + '/api/maps/rev4', { method: 'DELETE' });
    assert.equal((await put('rev4', map('back'), 7)).status, 200);
  });

  test('a database made before revisions existed is upgraded in place', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const old = join(dir, 'old-schema.db');
    const db = new DatabaseSync(old);
    db.exec(`CREATE TABLE maps (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'Untitled map', color TEXT, data TEXT NOT NULL, updated INTEGER NOT NULL);`);
    db.prepare('INSERT INTO maps (id,title,color,data,updated) VALUES (?,?,?,?,?)').run('legacy', 'L', null, JSON.stringify({ id: 'legacy', title: 'L', nodes: {} }), 1);
    db.close();
    const p = await freePort();
    const env = { ...process.env, PORT: String(p), DB_PATH: old };
    for (const k of ['HOST', 'ACCESS_TOKEN', 'ALLOWED_HOSTS', 'IMPORT_TOKEN']) delete env[k];
    const srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'server.js')], { env, stdio: 'ignore' });
    try {
      await waitFor(`http://127.0.0.1:${p}/healthz`);
      const r = await fetch(`http://127.0.0.1:${p}/api/maps/legacy`);
      assert.equal(r.status, 200);
      assert.equal(etag(r), 1);
      // The folder columns arrive with the same upgrade, so a database made
      // before folders existed answers the list the way a current one does.
      const row = (await (await fetch(`http://127.0.0.1:${p}/api/maps`)).json()).find(m => m.id === 'legacy');
      assert.equal('folderId' in row, true);
      assert.equal(row.pinned, 0);
    } finally { await stop(srv); }
  });
});

// Each save was up to five statements, each committed and synced on its own in
// rollback-journal mode. The database now runs in WAL mode and a save is one
// transaction: the map, its revision and its version history land together.
// Folders (issue #80). The server has one writer, so deleting a folder does the
// move the cloud store reaches with a tombstone: maps and child folders move up a
// level in the same transaction that removes the row. What the client needs from
// this side is that the list carries `pinned` and `folderId` at all.
describe('self-hosted server - folders', () => {
  const folders = async () => (await (await fetch(base + '/api/folders')).json());
  const mapRows = async () => (await (await fetch(base + '/api/maps')).json());

  test('a folder is created, renamed and filed, and the list carries the parent', async () => {
    assert.deepEqual(await folders(), [], 'a server that never had folders answers an empty list');
    assert.equal((await json('POST', '/api/folders', { id: 'fa', name: 'Work' })).status, 201);
    assert.equal((await json('POST', '/api/folders', { id: 'fb', name: 'Later', parentId: 'fa' })).status, 201);
    assert.equal((await json('POST', '/api/folders', { id: 'fa', name: 'Work 2026' })).status, 201);

    const rows = await folders();
    assert.deepEqual(rows.map(f => [f.id, f.name, f.parentId]).sort(), [['fa', 'Work 2026', null], ['fb', 'Later', 'fa']]);
    assert.ok(rows.every(f => typeof f.updated === 'number'), 'the list is sortable without reading the maps');
  });

  test('a write keeps the fields it leaves out, so a stale tab cannot undo another\'s change', async () => {
    assert.equal((await json('POST', '/api/folders', { id: 'pa', name: 'Parent', parentId: null })).status, 201);
    assert.equal((await json('POST', '/api/folders', { id: 'pk', name: 'Kid', parentId: null })).status, 201);
    // One tab files pk under pa; another, which still shows it at the top, renames it.
    assert.equal((await json('POST', '/api/folders', { id: 'pk', parentId: 'pa' })).status, 201);
    assert.equal((await json('POST', '/api/folders', { id: 'pk', name: 'Kid renamed' })).status, 201);
    let row = (await folders()).find(f => f.id === 'pk');
    assert.deepEqual([row.name, row.parentId], ['Kid renamed', 'pa'], 'the rename keeps the move');
    // And a move keeps a rename made meanwhile.
    assert.equal((await json('POST', '/api/folders', { id: 'pk', parentId: null })).status, 201);
    row = (await folders()).find(f => f.id === 'pk');
    assert.deepEqual([row.name, row.parentId], ['Kid renamed', null], 'the move keeps the rename');
  });

  test('a folder cannot be its own parent, and an id has to be a path segment', async () => {
    assert.equal((await json('POST', '/api/folders', { id: 'fc', parentId: 'fc' })).status, 400);
    assert.equal((await json('POST', '/api/folders', { id: '../etc', name: 'x' })).status, 400);
    assert.equal((await json('POST', '/api/folders', { name: 'no id' })).status, 400);
    assert.equal((await json('POST', '/api/folders', [])).status, 400);
  });

  test('a folder naming a parent that does not exist lands at the top level', async () => {
    assert.equal((await json('POST', '/api/folders', { id: 'fd', name: 'Orphan', parentId: 'gone' })).status, 201);
    assert.equal((await folders()).find(f => f.id === 'fd').parentId, null);
  });

  test('the map list carries the folder and the pin, not just the open map', async () => {
    assert.equal((await json('PUT', '/api/maps/fm1', { title: 'Filed', nodes: {}, pinned: true, folderId: 'fa' })).status, 200);
    const row = (await mapRows()).find(m => m.id === 'fm1');
    assert.equal(row.folderId, 'fa');
    assert.equal(row.pinned, 1, 'only the open map showed its pin before this');
  });

  test('deleting a folder moves its maps and child folders up one level', async () => {
    await json('POST', '/api/folders', { id: 'p', name: 'Parent' });
    await json('POST', '/api/folders', { id: 'c', name: 'Child', parentId: 'p' });
    await json('PUT', '/api/maps/dm1', { title: 'In C', nodes: {}, folderId: 'c' });

    const r = await json('DELETE', '/api/folders/c');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, moved: 1, deleted: 0 });

    assert.equal((await folders()).some(f => f.id === 'c'), false);
    assert.equal((await folders()).find(f => f.id === 'p').parentId, null);
    const map = await (await fetch(base + '/api/maps/dm1')).json();
    assert.equal(map.folderId, 'p', 'the map itself moved, so the column and the map agree');
  });

  test('deleteMaps takes the maps with it, history included, and nothing else', async () => {
    await json('POST', '/api/folders', { id: 'q', name: 'Doomed' });
    await json('PUT', '/api/maps/dq1', { title: 'Gone', nodes: {}, folderId: 'q' });
    await json('PUT', '/api/maps/dq2', { title: 'Kept', nodes: {}, folderId: 'p' });

    const r = await json('DELETE', '/api/folders/q?deleteMaps=1');
    assert.deepEqual(await r.json(), { ok: true, moved: 0, deleted: 1 });

    assert.equal((await fetch(base + '/api/maps/dq1')).status, 404);
    assert.deepEqual(await (await fetch(base + '/api/maps/dq1/versions')).json(), []);
    assert.equal((await fetch(base + '/api/maps/dq2')).status, 200, 'a map outside the folder is untouched');
    assert.equal((await folders()).some(f => f.id === 'q'), false);
  });

  // Two rules that live in two files and have quietly diverged twice already in
  // this repository's history (a setting named before it existed, a list column
  // never returned). They are cheap to pin.
  test('every statement that writes a map bumps its revision', () => {
    const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
    const writes = src.match(/UPDATE maps SET [^']+/g) || [];
    assert.ok(writes.length >= 3, 'the map writes are still here to check');
    for (const sql of writes) {
      assert.match(sql, /rev=rev\+1/,
        'a write that a tab holding the map cannot notice: ' + sql);
    }
  });

  test('the depth limit is the same number as the one the sidebar checks against', () => {
    const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
    const server = readFileSync(join(ROOT, 'server.js'), 'utf8');
    const inApp = /const MAX_FOLDER_DEPTH = (\d+);/.exec(app);
    const inServer = /const FOLDER_DEPTH = (\d+);/.exec(server);
    assert.ok(inApp && inServer, 'both sides declare the limit');
    assert.equal(inApp[1], inServer[1],
      'a folder the server accepts has to be one the sidebar can draw, and the other way round');
  });

  test('deleting a folder that is already gone is a 404, not a silent success', async () => {
    assert.equal((await json('DELETE', '/api/folders/never-was')).status, 404);
  });

  test('re-filing a map bumps its revision, so a tab holding it gets the usual 409', async () => {
    await json('POST', '/api/folders', { id: 'r1', name: 'R1' });
    await json('POST', '/api/folders', { id: 'r2', name: 'R2' });
    const saved = await json('PUT', '/api/maps/rf1', { title: 'Filed', nodes: {}, folderId: 'r1' });
    assert.equal(saved.status, 200);
    const rev = Number(/(\d+)/.exec(saved.headers.get('etag'))[1]);

    assert.equal((await json('DELETE', '/api/folders/r1')).status, 200);

    const after = await fetch(base + '/api/maps/rf1');
    const nextRev = Number(/(\d+)/.exec(after.headers.get('etag'))[1]);
    assert.equal(nextRev, rev + 1, 'the move is a write to the map');
    // The stale tab still holds `rev`; its save must be refused, not applied with
    // the old folderId, which would put the map somewhere its folder no longer is.
    const stale = await fetch(base + '/api/maps/rf1', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': '"' + rev + '"' },
      body: JSON.stringify({ title: 'Stale', nodes: {}, folderId: 'r1' }),
    });
    assert.equal(stale.status, 409);
    assert.equal((await (await fetch(base + '/api/maps/rf1')).json()).folderId, undefined, 'the map stays at the top level');
  });

  test('a move that would nest a folder inside its own subfolder is refused', async () => {
    await json('POST', '/api/folders', { id: 'mp', name: 'Parent' });
    await json('POST', '/api/folders', { id: 'mc', name: 'Child', parentId: 'mp' });
    await json('POST', '/api/folders', { id: 'mg', name: 'Grandchild', parentId: 'mc' });

    for (const parentId of ['mc', 'mg']) {
      const r = await json('POST', '/api/folders', { id: 'mp', name: 'Parent', parentId });
      assert.equal(r.status, 400, 'moving Parent under ' + parentId + ' would close a loop');
      assert.match((await r.json()).error, /subfolders|loop/);
    }
    // Nothing was written by the refusals.
    assert.equal((await folders()).find(f => f.id === 'mp').parentId, null);
    assert.equal((await folders()).find(f => f.id === 'mc').parentId, 'mp');
  });

  test('a move past the depth limit is refused, counting the subtree it carries', async () => {
    for (let i = 1; i <= 9; i++) await json('POST', '/api/folders', { id: 'd' + i, name: 'D' + i, parentId: i === 1 ? null : 'd' + (i - 1) });
    await json('POST', '/api/folders', { id: 't1', name: 'T1' });
    await json('POST', '/api/folders', { id: 't2', name: 'T2', parentId: 't1' });
    await json('POST', '/api/folders', { id: 't3', name: 'T3', parentId: 't2' });

    // T1 is three levels tall; under D9 (level 9) its deepest leaf would be 12.
    const moved = await json('POST', '/api/folders', { id: 't1', name: 'T1', parentId: 'd9' });
    assert.equal(moved.status, 400);
    assert.match((await moved.json()).error, /more than 10 levels deep/);

    // Under D7 the same subtree ends exactly at level 10, which is the limit.
    const fits = await json('POST', '/api/folders', { id: 't1', name: 'T1', parentId: 'd7' });
    assert.equal(fits.status, 201, 'ten levels is the limit, not seven');
    assert.equal((await folders()).find(f => f.id === 't1').parentId, 'd7');
  });
});

describe('self-hosted server - storage', () => {
  test('the database is in WAL mode', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    await json('PUT', '/api/maps/walcheck', { id: 'walcheck', title: 'W', nodes: {} });
    const db = new DatabaseSync(join(dir, 'test.db'), { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal'); }
    finally { db.close(); }
  });
  test('a save and a delete each run as one transaction', () => {
    const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
    assert.match(src, /const upsert = \(m\) => inTransaction\(/);
    assert.match(src, /req\.method === 'DELETE'\) \{ inTransaction\(\(\) => dropMaps\(\[id\]\)\);/);
    assert.match(src, /db\.exec\('BEGIN IMMEDIATE'\)/);
  });
  test('an image in history is stored once, read back whole, and dropped with its last version', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const img = c => 'data:image/png;base64,' + c.repeat(8000);
    const blobs = () => {
      const db = new DatabaseSync(join(dir, 'test.db'), { readOnly: true });
      try { return db.prepare('SELECT COUNT(*) AS n FROM version_blobs').get().n; } finally { db.close(); }
    };
    const save = (id, image, text) => json('PUT', '/api/maps/' + id, { id, title: 'B', nodes: { a: { id: 'a', text, image } } });
    const before = blobs();
    await save('blob1', img('A'), 'one');
    await save('blob2', img('A'), 'one');
    assert.equal(blobs(), before + 1, 'two maps share one copy');
    await save('blob1', img('A'), 'two');
    assert.equal(blobs(), before + 1, 'a text edit keeps it');
    const [{ ts }] = await (await json('GET', '/api/maps/blob1/versions')).json();
    const old = await (await json('GET', '/api/maps/blob1/versions/' + ts)).json();
    assert.equal(old.nodes.a.image, img('A'), 'a version reads back with the image itself');
    await save('blob1', img('B'), 'two');
    assert.equal(blobs(), before + 2, 'the other map still uses the first image');
    await json('DELETE', '/api/maps/blob1');
    assert.equal(blobs(), before + 1);
    await json('DELETE', '/api/maps/blob2');
    assert.equal(blobs(), before, 'nothing is left behind');
  });
  test('deleting a folder with its maps drops their images too, but not one another map uses', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const blobs = () => {
      const db = new DatabaseSync(join(dir, 'test.db'), { readOnly: true });
      try { return db.prepare('SELECT COUNT(*) AS n FROM version_blobs').get().n; } finally { db.close(); }
    };
    const save = (id, c, folderId) => json('PUT', '/api/maps/' + id, { id, title: id, folderId, nodes: { a: { id: 'a', text: 'x', image: 'data:image/png;base64,' + c.repeat(8000) } } });
    const start = blobs();
    await json('POST', '/api/folders', { id: 'imgf', name: 'Images' });
    await save('imgf1', 'E', 'imgf'); await save('imgf2', 'F', 'imgf'); await save('imgkeep', 'F');
    assert.equal(blobs(), start + 2);
    assert.equal((await fetch(base + '/api/folders/imgf?deleteMaps=1', { method: 'DELETE' })).status, 200);
    assert.equal(blobs(), start + 1, 'only the image the surviving map holds is left');
    await fetch(base + '/api/maps/imgkeep', { method: 'DELETE' });
    assert.equal(blobs(), start);
  });
  test('a save still writes the map and its first version together', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    assert.equal((await json('PUT', '/api/maps/txcheck', { id: 'txcheck', title: 'T', nodes: {} })).status, 200);
    const db = new DatabaseSync(join(dir, 'test.db'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM maps WHERE id = ?').get('txcheck').n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM map_versions WHERE id = ?').get('txcheck').n, 1);
    } finally { db.close(); }
  });
});
