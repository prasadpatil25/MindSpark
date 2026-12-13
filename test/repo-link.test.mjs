// Settings -> Account -> Repository is a link to the repository on its forge.
// The address is built from the user's own input (the repository name and a
// self-hosted instance URL) and ends up in an href, so it is tested for every
// forge, for names that need encoding, and for what is shown before sign-in.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadStore } from './helpers/cloudstore-harness.mjs';
import { loadFns } from './helpers/load-app-fns.mjs';

function signedIn(forgeId, { repo = 'mindspark-maps', owner = null, user = { login: 'ada' }, instance = null } = {}) {
  const { FORGES, CloudStore } = loadStore(async () => { throw new Error('no network in this test'); });
  CloudStore.forge = FORGES[forgeId];
  CloudStore.instance = instance;
  CloudStore.repo = repo;
  CloudStore.repoOwner = owner;
  CloudStore.user = user;
  return CloudStore;
}

describe('the repository\'s address on its forge', () => {
  test('GitHub: the signed-in account owns the repository unless one was named', () => {
    assert.equal(signedIn('github').repoWebUrl(), 'https://github.com/ada/mindspark-maps');
    assert.equal(signedIn('github').repoFullName(), 'ada/mindspark-maps');
    assert.equal(signedIn('github', { owner: 'team' }).repoWebUrl(), 'https://github.com/team/mindspark-maps');
  });

  test('a self-hosted Gitea or GitLab answers on its own address', () => {
    assert.equal(signedIn('gitea', { instance: 'https://git.example.org', user: { login: 'ada' } }).repoWebUrl(),
      'https://git.example.org/ada/mindspark-maps');
    assert.equal(signedIn('gitlab', { instance: 'https://gitlab.example.org', user: { username: 'ada' } }).repoWebUrl(),
      'https://gitlab.example.org/ada/mindspark-maps', 'GitLab names the account `username`');
  });

  test('a GitLab project in nested groups keeps its slashes', () => {
    const s = signedIn('gitlab', { instance: 'https://gitlab.com', owner: 'acme/design', user: { username: 'ada' } });
    assert.equal(s.repoWebUrl(), 'https://gitlab.com/acme/design/mindspark-maps');
  });

  test('every part of the path is encoded, so a name cannot leave the repository page', () => {
    const s = signedIn('github', { repo: 'maps?tab=x#y', owner: 'a b' });
    assert.equal(s.repoWebUrl(), 'https://github.com/a%20b/maps%3Ftab%3Dx%23y');
  });

  test('nothing to link before someone is signed in', () => {
    const s = signedIn('github', { user: null });
    assert.equal(s.repoFullName(), null, 'the owner is not known yet');
    assert.equal(s.repoWebUrl(), null);
  });

  test('an instance that is not a web address gives no link', () => {
    const s = signedIn('gitea', { instance: 'javascript:alert(1)//' });
    assert.equal(s.repoWebUrl(), null);
  });
});

describe('the Account row', () => {
  const document = {
    createElement: tag => ({ tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }),
  };
  const link = CloudStore => loadFns(['repoLink', 'forgeName'], { CloudStore, document, MODE: 'cloud' }).repoLink();

  test('is a link that opens the repository in a new tab and says so', () => {
    const a = link(signedIn('github'));
    assert.equal(a.tag, 'a');
    assert.equal(a.href, 'https://github.com/ada/mindspark-maps');
    assert.equal(a.textContent, 'ada/mindspark-maps', 'the full name: the setting alone does not say whose');
    assert.equal(a.target, '_blank');
    assert.equal(a.rel, 'noopener noreferrer', 'the forge page gets no handle on the app');
    assert.match(a.attrs['aria-label'], /opens on GitHub in a new tab/);
  });

  test('is left as plain text when no one is signed in', () => {
    assert.equal(link(signedIn('github', { user: null })), null);
  });
});
