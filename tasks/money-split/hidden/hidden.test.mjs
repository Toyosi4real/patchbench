import test from 'node:test';
import assert from 'node:assert/strict';
import { allocate } from '../src/allocate.mjs';

const total = (parts) => parts.reduce((a, b) => a + BigInt(b), 0n);

test('gives leftovers to the largest fractions', () => {
  assert.deepEqual(allocate(10, [1, 5, 1]), [2, 7, 1]);
  assert.deepEqual(allocate(5, [3, 3, 1]), [2, 2, 1]);
  assert.deepEqual(allocate(7, [2, 3]), [3, 4]);
});

test('breaks ties toward earlier parts', () => {
  assert.deepEqual(allocate(2, [1, 1, 1, 1]), [1, 1, 0, 0]);
});

test('mirrors negative totals', () => {
  assert.deepEqual(allocate(-100, [1, 1, 1]), [-34, -33, -33]);
  for (const part of allocate(-1, [0, 1, 1])) assert.ok(!Object.is(part, -0));
});

test('handles zero totals and zero weights', () => {
  assert.deepEqual(allocate(0, [1, 2]), [0, 0]);
  assert.deepEqual(allocate(5, [0, 1, 0]), [0, 5, 0]);
});

test('is exact near the largest safe integer', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(allocate(max, [1, 1]), [4503599627370496, 4503599627370495]);
  const weights = [max, max - 1, max - 2, 7];
  assert.equal(total(allocate(max, weights)), BigInt(max));
  assert.deepEqual(allocate(max, [max, 0]), [max, 0]);
});

test('always sums to the total', () => {
  let seed = 12345;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 500; i++) {
    const amount = next(100000) - 50000;
    const weights = Array.from({ length: 1 + next(8) }, () => next(50));
    weights[0]++;
    assert.equal(total(allocate(amount, weights)), BigInt(amount));
  }
});

test('rejects invalid input', () => {
  assert.throws(() => allocate(1.5, [1]), TypeError);
  assert.throws(() => allocate(2 ** 53, [1]), TypeError);
  assert.throws(() => allocate(1, [0.5]), TypeError);
  assert.throws(() => allocate(1, ['1']), TypeError);
  assert.throws(() => allocate(1, [2, -1]), RangeError);
  assert.throws(() => allocate(1, [0, 0]), RangeError);
  assert.throws(() => allocate(1, []), RangeError);
});
