import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../src/allocate.mjs';

test('splits evenly divisible totals', () => {
  assert.deepEqual(allocate(100, [1, 1]), [50, 50]);
});

test('three equal parts of a dollar add up', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
});
