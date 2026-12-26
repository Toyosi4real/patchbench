The API gateway limits each customer with the token bucket in `src/bucket.mjs`, used by `src/limiter.mjs`. Extend it so that requests can have different costs, and fix the problems below. Keep the existing constructor options.

- `limiter.tryAcquire(key, cost = 1)` returns `{ allowed, remaining, retryAfterMs }`.
- Each key has its own bucket that starts full with `capacity` tokens and refills continuously at `refillPerSec`, never beyond `capacity`. Fractions of a token must not be lost between calls, however frequent.
- An allowed request takes `cost` tokens. A refused request takes nothing.
- `remaining` is the number of whole tokens left after the call, rounded down.
- `retryAfterMs` is 0 when allowed. Otherwise it is the smallest whole number of milliseconds after which the same request would be allowed, or `Infinity` if `cost` is more than `capacity`.
- `now` may jump backwards. That must not add or remove tokens, and refilling carries on from the new time.
- `cost` must be a positive finite number, otherwise throw a `RangeError` without creating a bucket.
- `limiter.sweep()` forgets every key whose bucket is full again, returning how many were forgotten. `limiter.size` is the number of keys held.
