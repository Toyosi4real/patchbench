`mapLimit` in `src/pool.mjs` is used to call a paid API. After one call fails it keeps launching more, and callers cannot cancel it. Fix it to behave as follows.

- `mapLimit(items, limit, fn, { signal } = {})` calls `fn(item, index)` for each item of any iterable, with at most `limit` calls running at once, and resolves to the results in input order.
- Items are taken from the iterable only when a call is about to start, so a long or endless iterable is never read ahead.
- If a call fails, whether by rejecting or by throwing, no further calls start. Calls already running are left to settle, and then the returned promise rejects with the first failure, whatever value it was.
- If `signal` is aborted, the same happens with `signal.reason`. If it is already aborted, `fn` is never called. An abort after everything has finished has no effect.
- If reading the iterable throws, treat that as a failure too.
- A `limit` that is not a positive integer gives a rejected promise with a `RangeError`.
