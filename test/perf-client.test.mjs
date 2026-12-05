// Smaller client-side performance fixes:
//  - typing in the map title rebuilt the whole sidebar on every key, and in
//    server mode fetched GET /api/maps each time;
//  - the local map backups (mindspark:backup:*) grew without bound until
//    localStorage was full;
//  - the Google Fonts stylesheet blocked first paint.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadFns, loadConst, extractConst } from './helpers/load-app-fns.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

describe('typing a map title', () => {
  test('relabels the open map\'s row instead of rebuilding the list', () => {
    const nm = { textContent: 'Old' };
    let refreshed = 0;
    const map = { id: 'm1', title: 'New name' };
    const { renameActiveListRow } = loadFns(['renameActiveListRow'], {
      map, refreshList: () => { refreshed++; },
      document: { querySelector: sel => (sel.includes('.map-item.active') ? nm : null) },
    });
    renameActiveListRow();
    assert.equal(nm.textContent, 'New name');
    assert.equal(refreshed, 0);
  });
  test('a map not listed yet gets a full refresh; a shared map needs none', () => {
    let refreshed = 0;
    const doc = { querySelector: () => null };
    loadFns(['renameActiveListRow'], { map: { id: 'n', title: 'x' }, refreshList: () => refreshed++, document: doc }).renameActiveListRow();
    assert.equal(refreshed, 1);
    loadFns(['renameActiveListRow'], { map: { id: 's', title: 'x', _cloudView: 'r' }, refreshList: () => refreshed++, document: doc }).renameActiveListRow();
    assert.equal(refreshed, 1);
  });
  test('the title input handler no longer calls refreshList()', () => {
    const start = APP.indexOf("$('#mapTitle').addEventListener('input'");
    const body = APP.slice(start, APP.indexOf('});', start));
    assert.ok(start > 0 && !/refreshList\(/.test(body) && /renameActiveListRow\(\)/.test(body));
  });
});

describe('the local backup cache stays bounded', () => {
  function fakeStorage(limitChars = Infinity) {
    const m = new Map();
    const used = () => [...m].reduce((n, [k, v]) => n + k.length + v.length, 0);
    return {
      m,
      get length() { return m.size; },
      key: i => [...m.keys()][i] ?? null,
      getItem: k => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => {
        const prev = m.get(k);
        m.set(k, String(v));
        if (used() > limitChars) { if (prev === undefined) m.delete(k); else m.set(k, prev);
          throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); }
      },
      removeItem: k => { m.delete(k); },
    };
  }
  function store(localStorage) {
    let t = 0;
    const DateStub = { now: () => ++t };
    return loadConst('CloudStore', {
      localStorage, Date: DateStub, BACKUP_KEEP: extractConst('BACKUP_KEEP'),
      isQuotaError: e => !!(e && e.name === 'QuotaExceededError'),
      DEFAULT_REPO: 'r', FORGES: { github: {} }, DEFAULT_FORGE: 'github',
    });
  }
  const backups = ls => [...ls.m.keys()].filter(k => k.startsWith('mindspark:backup:')).map(k => k.slice(17)).sort();

  test('only the most recently used backups are kept', () => {
    const ls = fakeStorage();
    const cs = store(ls);
    const keep = extractConst('BACKUP_KEEP');
    for (let i = 0; i < keep + 5; i++) cs._putBackup('m' + String(i).padStart(2, '0'), '{}', false);
    const left = backups(ls);
    assert.equal(left.length, keep);
    assert.ok(!left.includes('m00') && left.includes('m' + String(keep + 4).padStart(2, '0')), 'the oldest went first');
  });

  test('a backup of a save that has not reached the forge is never evicted', () => {
    const ls = fakeStorage();
    const cs = store(ls);
    cs._putBackup('unsynced', '{"edit":1}', true);
    for (let i = 0; i < 40; i++) cs._putBackup('m' + i, '{}', false);
    assert.ok(backups(ls).includes('unsynced'));
    cs._backupSynced('unsynced');
    for (let i = 40; i < 80; i++) cs._putBackup('m' + i, '{}', false);
    assert.ok(!backups(ls).includes('unsynced'), 'once synced it is a cache like the rest');
  });

  test('a full quota makes room by evicting old clean backups, oldest first', () => {
    const ls = fakeStorage(3000);
    const cs = store(ls);
    cs._putBackup('a', 'x'.repeat(900), false);
    cs._putBackup('b', 'x'.repeat(900), false);
    cs._putBackup('c', 'x'.repeat(900), false);
    assert.equal(cs._putBackup('d', 'x'.repeat(900), true), true);
    assert.deepEqual(backups(ls), ['b', 'c', 'd']);
  });

  test('with only unsynced backups in the way, the write fails rather than losing one', () => {
    const ls = fakeStorage(2500);
    const cs = store(ls);
    cs._putBackup('a', 'x'.repeat(1100), true);
    cs._putBackup('b', 'x'.repeat(1100), true);
    assert.equal(cs._putBackup('c', 'x'.repeat(1100), true), false);
    assert.deepEqual(backups(ls), ['a', 'b']);
  });

  test('save marks its backup unsynced first and synced after the forge accepts it', () => {
    const at = /async save\(map\)\{\r?\n\s*map\.updated=Date\.now\(\);/.exec(APP);   // CloudStore's; LF or CRLF checkout
    assert.ok(at, 'CloudStore.save not found');
    const save = APP.slice(at.index);
    const body = save.slice(0, /\r?\n {2}\},/.exec(save).index);
    assert.match(body, /this\.lastBackupOk=this\._putBackup\(map\.id, json, true\);/);
    assert.ok(body.indexOf('_commitMerged(') < body.indexOf('this._backupSynced(map.id)'));
  });
});

describe('web fonts do not block first paint', () => {
  const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const BOOT = readFileSync(new URL('../public/boot.js', import.meta.url), 'utf8');
  test('the stylesheet is loaded as print media and switched on by boot.js', () => {
    assert.match(HTML, /fonts\.googleapis\.com\/css2[^"]*" rel="stylesheet" media="print" id="gfonts">/);
    assert.match(BOOT, /getElementById\('gfonts'\)/);
    assert.match(BOOT, /_gf\.media='all'/);
  });
  test('the look applied at boot is re-measured once the fonts arrive', () => {
    assert.match(BOOT, /dispatchEvent\(new Event\('ms-fonts-ready'\)\)/);
    assert.match(APP, /addEventListener\('ms-fonts-ready'/);
  });
});
