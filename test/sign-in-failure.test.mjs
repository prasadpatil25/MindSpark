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

const probe = (fetchImpl, url = 'https://api.github.com/', timeoutMs) =>
  loadFns(['forgeHostResponds'], { fetch: fetchImpl }).forgeHostResponds(url, timeoutMs);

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
    assert.ok(seen[0].signal instanceof AbortSignal, 'the probe is armed with a timeout signal');
  });

  test('a connection that hangs is abandoned, not waited on twice', async () => {
    let armed;
    // Stands in for a socket that accepts and then never answers. The pending
    // timer is what a real connection also holds: AbortSignal.timeout() refs
    // nothing, so without a live handle Node drains the loop before it fires.
    const hung = (url, init) => new Promise((_, reject) => {
      armed = init.signal;
      const socket = setTimeout(() => reject(new Error('the peer never answered')), 5000);
      init.signal.addEventListener('abort', () => { clearTimeout(socket); reject(init.signal.reason); });
    });
    const started = Date.now();
    assert.equal(await probe(hung, 'https://api.github.com/', 50), false);
    assert.equal(armed.aborted, true, 'the probe gave up on its own, the peer did not answer');
    assert.ok(Date.now() - started < 5000, 'a silent packet drop reads as unreachable, promptly');
  });
});

describe('signInFailure - one message per cause', () => {
  test('answered: names the host and the origin and says CORS', () => {
    const msg = failure(FORGES.github, 'api.github.com', 'https://maps.example.com', true);
    assert.match(msg, /api\.github\.com/);
    assert.match(msg, /https:\/\/maps\.example\.com/);
    assert.match(msg, /CORS/);
  });

  test('answered: a forge hint is not offered, because a readable answer is not a blocked network', () => {
    const forged = { label: 'GitHub', unreachableHint: 'SET THE PROXY AND REDEPLOY' };
    const msg = failure(forged, 'api.github.com', 'https://maps.example.com', true);
    assert.match(msg, /answered/);
    assert.doesNotMatch(msg, /SET THE PROXY/,
      'proxy advice here sends people to change a setting that does not fix a readable answer');
  });

  test('no connection: names the host, names the causes, and never says CORS', () => {
    const msg = failure(FORGES.github, 'api.github.com', 'https://maps.example.com', false);
    assert.match(msg, /could not open a connection to api\.github\.com/);
    assert.match(msg, /DNS, a firewall, a VPN or a blocking proxy/);
    assert.doesNotMatch(msg, /CORS/, 'sending people to CORS here is the bug this replaced');
  });

  test('no connection: a hint is appended only for the forge that carries one', () => {
    const hint = 'If you run this deployment, its Worker can reach the API for you.';
    const withHint = failure({ label: 'GitHub', unreachableHint: hint }, 'api.github.com', 'https://maps.example.com', false);
    assert.ok(withHint.endsWith(' ' + hint), 'the hint is one extra sentence, not a replacement');

    for (const key of ['gitea', 'gitlab']) {
      const msg = failure(FORGES[key], key === 'gitea' ? 'git.example.com' : 'gitlab.com', 'https://maps.example.com', false);
      assert.match(msg, /could not open a connection/);
      assert.ok(!msg.includes(hint), key + ' ships no deployment hint, so nothing is appended');
    }
  });
});
