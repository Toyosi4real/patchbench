`IntervalSet` in `src/intervals.mjs` tracks booked time. Double bookings slip through because its ranges drift out of shape. Fix it.

- Ranges are half-open: `[start, end)` includes `start` and excludes `end`. Bounds are finite numbers.
- `add(start, end)` marks a range as covered. `remove(start, end)` clears one, which may split an existing range in two. Both return the set itself.
- `toArray()` returns `[start, end]` pairs, sorted, that never overlap or touch: touching ranges are merged. Changing the returned array must not affect the set.
- `contains(point)` reports whether a point is covered. `overlaps(start, end)` reports whether any covered point lies in the range; an empty range overlaps nothing.
- `total` is the covered length.
- An empty range (`start === end`) changes nothing. `start > end` or a bound that is not a finite number throws a `RangeError`, in `overlaps` too.
