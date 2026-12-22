// Question numbers in the IITian look's margin: numbering, placement, wiring.
// The maths is loaded from the shipped public/app.js (AGENTS.md rule 4); how it
// looks has to be checked in a browser.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractConst, extractFunction, loadFns } from './helpers/load-app-fns.mjs';

const { examLetter, examQuestions, examPlace, examMarks } =
  loadFns(['examLetter', 'examQuestions', 'examPlace', 'examMarks', 'rulerSpread']);
const { gap, partsFrom } = extractConst('EXAM_MARGIN');
const place = (qs, k = 1) => examPlace(qs, k, gap, partsFrom);
const branch = (id, side, y, partYs = []) =>
  ({ id, side, x: 0, y, parts: partYs.map((py, i) => ({ id: id + i, x: 0, y: py })) });

describe('question numbering', () => {
  test('parts are lettered past z', () => {
    assert.deepEqual([0, 1, 25, 26, 27, 51, 52, 701, 702].map(examLetter),
      ['a', 'b', 'z', 'aa', 'ab', 'az', 'ba', 'zz', 'aaa']);
  });

  test('questions run down the right side, then the left', () => {
    const qs = examQuestions([branch('l2', 'left', 300), branch('r2', 'right', 200), branch('l1', 'left', 10), branch('r1', undefined, 20)]);
    assert.deepEqual(qs.map(q => [q.id, q.no, q.col]), [['r1', 1, 1], ['r2', 2, 1], ['l1', 3, 0], ['l2', 4, 0]]);
  });

  test('parts are lettered top to bottom, whatever order they are stored in', () => {
    const [q] = examQuestions([branch('r', 'right', 100, [150, 50, 100])]);
    assert.deepEqual(q.parts.map(p => [p.y, p.letter]), [[50, 'a'], [100, 'b'], [150, 'c']]);
  });
});

test('marks name their question when its neighbour sits between', () => {
  assert.equal(examMarks({ no: 2, col: 1, marks: '3/6' }), '3/6');
  assert.equal(examMarks({ no: 7, col: 0, marks: '5/6' }), 'Q7 5/6');
  assert.equal(examMarks({ no: 7, col: 0, marks: '' }), '');
});

describe('margin placement', () => {
  test('zoomed out, a number sits level with its branch and parts are left off', () => {
    const at = place(examQuestions([branch('r', 'right', 200, [150, 200, 250])]), 0.5);
    assert.deepEqual([...at], [['r', 100]]);
  });

  test('zoomed in, every part has its line and the number goes above the first', () => {
    const at = place(examQuestions([branch('r', 'right', 200, [150, 200, 250])]));
    assert.deepEqual(Object.fromEntries(at), { r: 150 - gap, r0: 150, r1: 200, r2: 250 });
  });

  test('two branches at one height keep the same height, in separate columns', () => {
    const at = place(examQuestions([branch('r', 'right', 100), branch('l', 'left', 100)]));
    assert.equal(at.get('r'), 100);
    assert.equal(at.get('l'), 100);
  });

  test('side-by-side siblings get spaced numbers and no pile of parts', () => {
    const qs = examQuestions([0, 1, 2, 3].map(i => branch('b' + i, 'right', 100, [200, 200, 200])));
    const at = place(qs);
    const ys = [...at.values()].sort((a, b) => a - b);
    assert.ok(qs.every(q => at.has(q.id)), 'every question is numbered');
    for (let i = 1; i < ys.length; i++) assert.ok(ys[i] - ys[i - 1] >= gap * 0.8 - 1e-9, ys.join());
  });
});

describe('margin wiring', () => {
  test('mounted by its look, synced by every render, moved by every pan', () => {
    assert.match(extractFunction('applyLook'), /_syncExamMarginLook\(\)/);
    assert.match(extractFunction('_syncExamMarginLook'), /_examBox\.remove\(\)/);
    assert.match(extractFunction('updateMinimap'), /_syncExamMargin\(\)/);
    assert.match(extractFunction('applyView'), /_placeExamMargin\(\)/);
  });
  test('marks show only zoomed in, with the parts, so they never sit on a fitted map', () => {
    assert.match(extractFunction('_placeExamMargin'), /classList\.toggle\('exam-zoomed', view\.k >= EXAM_MARGIN\.partsFrom\)/);
  });
  test('the ruler and the margin share one set of buttons, keys and jump', () => {
    for (const fn of ['_syncExamMargin', '_syncRulerBranches']) assert.match(extractFunction(fn), /syncNodeButtons\(/);
    for (const fn of ['_syncExamMarginLook', '_wireScholarRuler']) assert.match(extractFunction(fn), /wireNodeButtons\(/);
  });
});

describe('the answer sheet header', () => {
  const EXAM_HEADER = extractConst('EXAM_HEADER');
  const { examHeaderBox } = loadFns(['examHeaderBox'], { EXAM_HEADER });

  test('sits above the first question, as wide as the map and never narrower than its fields', () => {
    const b = examHeaderBox({ minx: -300, miny: 100, maxx: 900, maxy: 800 });
    assert.equal(b.left, -300);
    assert.equal(b.top + b.height + EXAM_HEADER.gap, 100, 'a gap above the topmost topic');
    assert.equal(b.width, 1200);
    assert.equal(examHeaderBox({ minx: 0, miny: 0, maxx: 50, maxy: 50 }).width, EXAM_HEADER.minW);
    assert.ok(EXAM_HEADER.minW > EXAM_HEADER.rollW + EXAM_HEADER.dateW + 100, 'room left for the subject');
  });

  test('fit to screen, the screen and the PNG all use the same box', () => {
    assert.match(extractFunction('computeFitView'), /examHeaderOn\(\) \? examHeaderBox\(b\)\.top : b\.miny/);
    assert.match(extractFunction('_syncExamHeader'), /examHeaderBox\(b\)/);
    const png = extractFunction('exportPNG');
    assert.match(png, /examHeaderBox\(\{minx,miny,maxx,maxy\}\)/);
    assert.match(png, /examHeaderFields\(\)/, 'the painter writes the same fields');
    assert.match(extractFunction('_syncExamMargin'), /_syncExamHeader\(\)/, 'kept up to date on every render');
    assert.match(extractFunction('_syncExamMarginLook'), /_syncExamHeader\(\)/, 'and removed with the look');
  });
});
