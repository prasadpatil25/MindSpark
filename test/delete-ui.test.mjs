// Deleting a map is a write to the forge like any other, and can fail like any
// other (session expired, instance down). The store keeps the map listed until
// the forge has agreed; the menu that triggered it must not say "deleted" over
// a failure it never looked at. What the delete itself does (holding saves,
// closing the tab) is covered in test/delete-and-shared-saves.test.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractFunction } from './helpers/load-app-fns.mjs';

describe('the row menu delete', () => {
  test('a delete that fails is reported, not announced as done', () => {
    const src = extractFunction('openRowMenu');
    const del = src.slice(src.indexOf('[data-a="del"]'));
    assert.match(del, /try\s*\{[^}]*await deleteMapEverywhere\(m\.id\)/, 'the removal is guarded');
    assert.match(del, /catch\s*\(e\)\s*\{[^}]*toast\(/, 'and its failure is shown');
    const done = del.indexOf("toast('Map deleted')"), tried = del.indexOf('await deleteMapEverywhere(m.id)');
    assert.ok(tried !== -1 && done > tried, '"Map deleted" only after the store agreed');
  });

  test('the menu deletes through the one path that holds the map\'s saves', () => {
    const del = extractFunction('openRowMenu');
    assert.doesNotMatch(del, /Store\.remove\(/, 'never straight to the store');
    assert.match(extractFunction('deleteMapEverywhere'), /await Store\.remove\(id\)/);
  });
});
