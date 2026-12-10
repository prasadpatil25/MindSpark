// Sign-in reads the forge API directly, and the browser can fail that in two
// ways that need different fixes: a CORS refusal (the host answered, the page
// may not read it) and no connection at all (DNS, firewall, VPN, blocking
// proxy). The app used to print the CORS wording for both, which sends people
// looking for a setting that does not exist. These tests cover the two helpers
// that now decide which sentence to say.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, extractConst } from './helpers/load-app-fns.mjs';

const FORGES = extractConst('FORGES');

const probe = (fetchImpl, url = 'https://api.github.com/') =>
  loadFns(['forgeHostResponds'], { fetch: fetchImpl }).forgeHostResponds(url);

const failure = (forge, host, origin, answered) =>
  loadFns(['signInFailure']).signInFailure(forge, host, origin, answered).message;

describe('forgeHostResponds - reachability, not permission', () => {
  test('any response at all counts, including one this page may not read', async () => {
    assert.equal(await probe(async () => ({ status: 403, type: 'opaque' })), true);
  });

  test('a rejected fetch is unreachable, which is what DNS and firewalls look like', async () => {
    assert.equal(await probe(async () => { throw new TypeError('Failed to fetch'); }), false);
  });

  test('the probe is no-cors and uncached: a readable response would depend on the headers under test', async () => {
    const seen = [];
    await probe(async (url, init) => { seen.push(init); return {}; });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].mode, 'no-cors');
    assert.equal(seen[0].cache, 'no-store');
  });
});

describe('signInFailure - one message per cause', () => {
  test('answered: names the host and origin, says CORS, offers no proxy advice', () => {
    const msg = failure(FORGES.github, 'api.github.com', 'https://maps.example.com', true);
    assert.match(msg, /api\.github\.com/);
    assert.match(msg, /https:\/\/maps\.example\.com/);
    assert.match(msg, /CORS/);
    assert.doesNotMatch(msg, /GH_OAUTH\.apiProxy/,
      'a readable-answer refusal is not solved by deploying a proxy');
  });

  test('no connection: says what it is, and points a GitHub deployer at the proxy', () => {
    const msg = failure(FORGES.github, 'api.github.com', 'https://maps.example.com', false);
    assert.match(msg, /could not open a connection to api\.github\.com/);
    assert.match(msg, /DNS, a firewall, a VPN or a blocking proxy/);
    assert.match(msg, /GH_OAUTH\.apiProxy/, 'the one actionable fix for this case is the proxy');
    assert.doesNotMatch(msg, /CORS/, 'sending people to CORS here is the bug this replaced');
  });

  test('no connection on a self-hosted forge: no GitHub-only advice', () => {
    for (const key of ['gitea', 'gitlab']) {
      const msg = failure(FORGES[key], key === 'gitea' ? 'git.example.com' : 'gitlab.com', 'https://maps.example.com', false);
      assert.match(msg, /could not open a connection/);
      assert.doesNotMatch(msg, /GH_OAUTH\.apiProxy/, key + ' cannot be proxied by this app');
    }
  });

  test('only GitHub ships the deployer hint, so the table stays one row per forge', () => {
    const withHint = Object.entries(FORGES).filter(([, f]) => f.unreachableHint).map(([k]) => k);
    assert.deepEqual(withHint, ['github']);
    assert.match(FORGES.github.unreachableHint, /deployment/,
      'the hint is addressed to whoever runs the deployment, not the end user');
  });
});
