export function allocate(totalCents, weights) {
  if (!Number.isSafeInteger(totalCents)) throw new TypeError('total must be a safe integer');
  for (const weight of weights) {
    if (!Number.isSafeInteger(weight)) throw new TypeError('weights must be safe integers');
  }
  if (weights.some((weight) => weight < 0)) throw new RangeError('weights must not be negative');
  // BigInt, because total * weight can be far beyond the safe integer range.
  const sum = weights.reduce((acc, weight) => acc + BigInt(weight), 0n);
  if (sum === 0n) throw new RangeError('weights must not sum to zero');

  const amount = BigInt(Math.abs(totalCents));
  const shares = weights.map((weight, index) => {
    const product = amount * BigInt(weight);
    return { index, cents: product / sum, rest: product % sum };
  });
  let leftover = amount - shares.reduce((acc, share) => acc + share.cents, 0n);
  const byRest = [...shares].sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  for (const share of byRest) {
    if (leftover === 0n) break;
    share.cents += 1n;
    leftover -= 1n;
  }
  return shares.map(({ cents }) => Number(totalCents < 0 ? -cents : cents));
}
