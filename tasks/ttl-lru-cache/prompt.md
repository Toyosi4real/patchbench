Users report that `src/cache.mjs` throws away entries they are still using, and that its size is wrong once entries get old. Fix it. The intended behaviour is:

- `new TtlLru({ capacity, ttlMs, now })` holds at most `capacity` live entries. `now` is a function returning the current time in milliseconds.
- An entry written at time `t` is expired once `now() >= t + ttlMs`. Expired entries are never returned or counted.
- `set(key, value)` stores a value, makes the key the most recently used, and restarts its lifetime. When a new key does not fit, expired entries are dropped first; only if there is still no room is the least recently used live entry evicted.
- `get(key)` returns the value, or `undefined` if there is none, and makes the key the most recently used. It does not extend the lifetime.
- `has(key)` reports whether a live entry exists, without affecting recency. Stored `undefined` values count as entries.
- `delete(key)` returns `true` only if a live entry was removed.
- `size` is the number of live entries.
