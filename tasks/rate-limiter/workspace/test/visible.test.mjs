import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/limiter.mjs';

test('allows up to capacity and then refuses', () => {
  const limiter = new RateLimiter({ capacity: 2, refillPerSec: 1, now: () => 0 });
  assert.deepEqual([1, 2, 3].map(() => limiter.tryAcquire('a').allowed), [true, true, false]);
  assert.equal(limiter.tryAcquire('b').allowed, true);
});

test('charges the cost of a request', () => {
  const limiter = new RateLimiter({ capacity: 10, refillPerSec: 1, now: () => 0 });
  assert.deepEqual(limiter.tryAcquire('a', 4), { allowed: true, remaining: 6, retryAfterMs: 0 });
});
