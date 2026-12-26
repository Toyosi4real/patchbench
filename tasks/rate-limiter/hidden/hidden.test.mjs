import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/limiter.mjs';

const make = (capacity, refillPerSec) => {
  const clock = { t: 0 };
  return { clock, limiter: new RateLimiter({ capacity, refillPerSec, now: () => clock.t }) };
};

test('a refused request takes nothing', () => {
  const { limiter } = make(5, 1);
  limiter.tryAcquire('a', 3);
  assert.deepEqual(limiter.tryAcquire('a', 3), { allowed: false, remaining: 2, retryAfterMs: 1000 });
  assert.equal(limiter.tryAcquire('a', 2).allowed, true);
});

test('keeps fractions between frequent calls', () => {
  const { clock, limiter } = make(1, 1);
  limiter.tryAcquire('a');
  for (clock.t = 125; clock.t < 1000; clock.t += 125) assert.equal(limiter.tryAcquire('a').allowed, false);
  assert.equal(limiter.tryAcquire('a').allowed, true);
});

test('retry time is exact and sufficient', () => {
  const { clock, limiter } = make(10, 3);
  limiter.tryAcquire('a', 10);
  const { retryAfterMs } = limiter.tryAcquire('a', 1);
  assert.equal(retryAfterMs, 334);
  clock.t = 333;
  assert.equal(limiter.tryAcquire('a', 1).allowed, false);
  clock.t = 334;
  assert.equal(limiter.tryAcquire('a', 1).allowed, true);
});

test('never fills beyond capacity', () => {
  const { clock, limiter } = make(3, 100);
  limiter.tryAcquire('a');
  clock.t = 60000;
  assert.equal(limiter.tryAcquire('a').remaining, 2);
});

test('impossible costs never become allowed', () => {
  const { limiter } = make(3, 1);
  assert.deepEqual(limiter.tryAcquire('a', 4), { allowed: false, remaining: 3, retryAfterMs: Infinity });
});

test('survives a clock that jumps backwards', () => {
  const { clock, limiter } = make(4, 1);
  clock.t = 10000;
  limiter.tryAcquire('a', 4);
  clock.t = 5000;
  assert.deepEqual(limiter.tryAcquire('a', 1), { allowed: false, remaining: 0, retryAfterMs: 1000 });
  clock.t = 6000;
  assert.equal(limiter.tryAcquire('a', 1).allowed, true);
});

test('supports fractional costs', () => {
  const { limiter } = make(2, 1);
  assert.deepEqual(limiter.tryAcquire('a', 0.5), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(limiter.tryAcquire('a', 1.5), { allowed: true, remaining: 0, retryAfterMs: 0 });
});

test('rejects bad costs without creating a bucket', () => {
  const { limiter } = make(2, 1);
  for (const cost of [0, -1, NaN, Infinity, '1', null]) assert.throws(() => limiter.tryAcquire('a', cost), RangeError);
  assert.equal(limiter.size, 0);
});

test('sweep forgets only full buckets', () => {
  const { clock, limiter } = make(4, 1);
  limiter.tryAcquire('a', 1);
  limiter.tryAcquire('b', 4);
  assert.equal(limiter.size, 2);
  assert.equal(limiter.sweep(), 0);
  clock.t = 1000;
  assert.equal(limiter.sweep(), 1);
  assert.equal(limiter.size, 1);
  assert.equal(limiter.tryAcquire('b', 2).allowed, false);
});
