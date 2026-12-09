// Sign-in reads the forge API, and the browser has to be able to do that. Two
// failures look the same to fetch() but need different fixes: a CORS refusal
// (the host answered, the page may not read it) and no connection at all (DNS,
// firewall, VPN, blocking proxy). The app used to print the CORS wording for
// both, which sends people looking for a setting that does not exist. It also
// gained an optional same-origin proxy for the deployments where the network
// simply cannot reach api.github.com.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFns, extractConst } from './helpers/load-app-fns.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHIPPED = extractConst('GH_OAUTH');

const base = (location, GH_OAUTH, forge = { id: 'github', apiBase: () => 'https://api.github.com' }, instance = null) =>
  loadFns(['forgeApiBase', 'oauthConfigured'], { GH_OAUTH, location, forge })
    .forgeApiBase(forge, instance);

const at = (href, hostname) => { const u = new URL(href); return { origin: u.origin, hostname: hostname || u.hostname }; };
const gh = { id: 'github', apiBase: () => 'https://api.github.com' };
const gitea = { id: 'gitea', apiBase: i => i + '/api/v1' };

describe('forgeApiBase - GitHub goes through the proxy only when one is configured', () => {
  test('the shipped config is direct, so forks and Pages keep working unchanged', () => {
    assert.equal(SHIPPED.apiProxy, '', 'ships blank: the proxy is opt-in');
    assert.equal(base(at('https://mindspark.githubpage.workers.dev'), SHIPPED, gh), 'https://api.github.com');
  });

  test('a same-origin path is resolved against the page, on any host', () => {
    const cfg = { ...SHIPPED, apiProxy: '/api/gh' };
    assert.equal(base(at('https://maps.example.com'), cfg, gh), 'https://maps.example.com/api/gh');
    assert.equal(base(at('https://fork.example.org/app'), cfg, gh), 'https://fork.example.org/api/gh');
  });

  test('an absolute proxy URL is used as-is, for the two-deploy Worker setup', () => {
    const cfg = { ...SHIPPED, appOrigin: 'https://maps.example.com', apiProxy: 'https://w.example.workers.dev/api/gh/' };
    assert.equal(base(at('https://maps.example.com/app'), cfg, gh), 'https://w.example.workers.dev/api/gh');
  });

  test('an absolute worker URL is refused to a copy that did not pin its origin', () => {
    // The #43 failure mode: a fork copying public/ would otherwise send every
    // token to the deployment that shipped that URL.
    const cfg = { ...SHIPPED, apiProxy: 'https://w.example.workers.dev/api/gh' };
    assert.equal(base(at('https://someone.github.io', 'someone.github.io'), cfg, gh), 'https://api.github.com');
    assert.equal(base(at('http://localhost:3000'), cfg, gh), 'https://api.github.com');
  });

  test('another forge is never routed to the GitHub proxy', () => {
    const cfg = { ...SHIPPED, appOrigin: 'https://maps.example.com', apiProxy: '/api/gh' };
    assert.equal(base(at('https://maps.example.com'), cfg, gitea, 'https://git.example.com'),
      'https://git.example.com/api/v1');
  });
});

describe('forgeHostResponds - reachability, not permission', () => {
  const probe = (fetchImpl, url = 'https://api.github.com/') =>
    loadFns(['forgeHostResponds'], { fetch: fetchImpl }).forgeHostResponds(url);

  test('a response of any status counts as reachable (a CORS refusal does not reject)', async () => {
    assert.equal(await probe(async () => ({ status: 403, type: 'opaque' })), true);
  });

  test('a rejected fetch is unreachable, which is what DNS and firewalls look like', async () => {
    assert.equal(await probe(async () => { throw new TypeError('Failed to fetch'); }), false);
  });

  test('the probe uses no-cors: otherwise the answer depends on the very headers under test', async () => {
    const seen = [];
    await probe(async (url, init) => { seen.push(init); return {}; });
    assert.equal(seen[0].mode, 'no-cors');
  });
});

describe('the Worker serves the proxy route', () => {
  const src = readFileSync(join(ROOT, 'worker', 'oauth-worker.js'), 'utf8');

  test('the route is registered before the 404', () => {
    assert.match(src, /url\.pathname\.startsWith\('\/api\/gh\/'\)/);
    assert.ok(src.indexOf('/api/gh/') < src.indexOf("return new Response('Not found'"),
      'the proxy must be reached before the fallback');
  });

  test('the upstream host is fixed and the path comes from the request', () => {
    assert.match(src, /'https:\/\/api\.github\.com' \+ url\.pathname\.slice\('\/api\/gh'\.length\)/);
    assert.doesNotMatch(src, /target\s*=\s*new URL\([^)]*searchParams/, 'no caller supplied upstream');
  });

  test('another origin cannot borrow it, and GitHub CORS headers are not copied through', () => {
    assert.match(src, /origin !== allowed/);
    assert.match(src, /key\.startsWith\('access-control-'\)/, 'upstream CORS headers are dropped');
  });
});
