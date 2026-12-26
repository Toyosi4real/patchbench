Invoices do not add up: `allocate` in `src/allocate.mjs` sometimes creates or loses cents. Fix it.

- `allocate(totalCents, weights)` splits a whole number of cents in proportion to `weights` and returns an array of the same length. The parts always sum to exactly `totalCents`.
- Each part starts as its exact share rounded toward zero. The leftover cents are then given out one each to the parts with the largest discarded fractions; ties go to the earlier part.
- A negative total (a refund) gives exactly the negated split of the positive total. Never return `-0`.
- It must be exact for every safe integer, including totals and weights near `Number.MAX_SAFE_INTEGER`.
- Throw a `TypeError` if the total or any weight is not a safe integer, and a `RangeError` if any weight is negative or the weights sum to zero (an empty list included).
