import test from 'node:test';
import assert from 'node:assert/strict';
import { IntervalSet } from '../src/intervals.mjs';

test('sorts and merges touching ranges', () => {
  assert.deepEqual(new IntervalSet().add(5, 6).add(1, 2).add(2, 5).toArray(), [[1, 6]]);
  assert.deepEqual(new IntervalSet().add(5, 6).add(1, 2).toArray(), [[1, 2], [5, 6]]);
});

test('removes from the middle and across ranges', () => {
  assert.deepEqual(new IntervalSet().add(0, 10).remove(3, 5).toArray(), [[0, 3], [5, 10]]);
  assert.deepEqual(new IntervalSet().add(0, 4).add(6, 10).remove(2, 8).toArray(), [[0, 2], [8, 10]]);
  assert.deepEqual(new IntervalSet().add(0, 4).remove(0, 4).toArray(), []);
  assert.deepEqual(new IntervalSet().add(0, 4).remove(4, 9).toArray(), [[0, 4]]);
});

test('treats ends as excluded', () => {
  const set = new IntervalSet().add(1, 3);
  assert.deepEqual([0, 1, 2.9, 3].map((p) => set.contains(p)), [false, true, true, false]);
  assert.equal(set.overlaps(3, 5), false);
  assert.equal(set.overlaps(0, 1), false);
  assert.equal(set.overlaps(2, 2.5), true);
  assert.equal(set.overlaps(2, 2), false);
});

test('ignores empty ranges', () => {
  assert.deepEqual(new IntervalSet().add(2, 2).toArray(), []);
  assert.deepEqual(new IntervalSet().add(0, 4).remove(2, 2).toArray(), [[0, 4]]);
});

test('rejects invalid ranges', () => {
  const set = new IntervalSet().add(0, 1);
  for (const [a, b] of [[2, 1], [NaN, 1], [0, Infinity], ['0', 1], [0, undefined]]) {
    for (const method of ['add', 'remove', 'overlaps']) assert.throws(() => set[method](a, b), RangeError);
  }
  assert.deepEqual(set.toArray(), [[0, 1]]);
});

test('protects its internal state', () => {
  const set = new IntervalSet().add(0, 1);
  const copy = set.toArray();
  copy[0][1] = 100;
  copy.push([5, 6]);
  assert.deepEqual(set.toArray(), [[0, 1]]);
});

test('agrees with a simple model on random edits', () => {
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const set = new IntervalSet();
  const cells = new Array(40).fill(false);
  for (let i = 0; i < 2000; i++) {
    const start = next(40);
    const end = start + next(41 - start);
    const adding = next(2) === 0;
    set[adding ? 'add' : 'remove'](start, end);
    cells.fill(adding, start, end);
    const expected = [];
    cells.forEach((on, at) => {
      if (!on) return;
      if (expected.at(-1)?.[1] === at) expected.at(-1)[1]++;
      else expected.push([at, at + 1]);
    });
    assert.deepEqual(set.toArray(), expected);
    assert.equal(set.total, cells.filter(Boolean).length);
  }
});
