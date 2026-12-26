import test from 'node:test';
import assert from 'node:assert/strict';
import { IntervalSet } from '../src/intervals.mjs';

test('keeps separate ranges apart', () => {
  assert.deepEqual(new IntervalSet().add(1, 2).add(5, 6).toArray(), [[1, 2], [5, 6]]);
});

test('joins ranges bridged by a new one', () => {
  assert.deepEqual(new IntervalSet().add(1, 3).add(5, 7).add(2, 6).toArray(), [[1, 7]]);
});
