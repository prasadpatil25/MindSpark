// The outline's arrow keys used to collect every visible row, checking each
// row's ancestors for a fold, on every press (#92). They now step through the
// tree from the current row. This checks the steps against the plain
// definition (document order, skipping anything inside a folded branch) on
// random trees with random folds.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns } from './helpers/load-app-fns.mjs';
import { El as FakeEl } from './helpers/fake-tree-dom.mjs';

// The tree-shaped fake DOM both this and the sidebar's key tests use: the two
// trees share one handler, so they share the DOM that handler walks.
const El = FakeEl;

function randomTree(seed) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const top = new El('ul', 'ol-tree');
  const all = [];
  const grow = (ul, depth) => {
    const n = depth === 0 ? 1 : Math.floor(rnd() * 4);
    for (let i = 0; i < n; i++) {
      const li = ul.append(new El('li', 'ol-node'));
      li.id = all.length; all.push(li);
      if (depth < 4 && rnd() < 0.7) {
        const sub = li.append(new El('ul', 'ol-sub'));
        grow(sub, depth + 1);
        if (!sub.children.length) li.children.pop();
        else if (rnd() < 0.3) li.cls.add('collapsed');
      }
    }
  };
  grow(top, 0);
  return { top, all };
}
// The definition: document order, minus rows inside a folded branch.
const parentRow = li => { const up = li.parentElement.parentElement; return up && up.tag === 'li' ? up : null; };
const visibleRows = all => all.filter(li => {
  for (let p = parentRow(li); p; p = parentRow(p)) if (p.cls.has('collapsed')) return false;
  return true;
});

describe('outline arrow keys', () => {
  const { olNextRow, olPrevRow, olLastVisible } = loadFns(['olOpenKids', 'olParentRow', 'olLastVisible', 'olNextRow', 'olPrevRow'], {});

  test('Down and Up step through exactly the visible rows, in order', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { top, all } = randomTree(seed);
      const rows = visibleRows(all);
      rows.forEach((li, i) => {
        assert.equal(olNextRow(li), rows[i + 1] || null, `seed ${seed}: down from ${li.id}`);
        assert.equal(olPrevRow(li), rows[i - 1] || null, `seed ${seed}: up from ${li.id}`);
      });
      assert.equal(olLastVisible(top.lastElementChild), rows.at(-1), `seed ${seed}: End`);
      assert.equal(top.firstElementChild, rows[0], `seed ${seed}: Home`);
    }
  });
});
