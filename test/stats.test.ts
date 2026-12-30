import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clopperPearson, comparePaired, fisherExact, holm, mulberry32, signFlipExact } from '../src/stats.ts';

const near = (actual: number, expected: number, tolerance = 1e-9): void => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not ${expected}`);

test("Fisher's exact test matches values worked by hand", () => {
  // The tea-tasting table: 3 of 4 against 1 of 4. The 70 ways to place 4 solves split 1, 16, 36, 16, 1.
  const tea = fisherExact(3, 4, 1, 4);
  near(tea.lower, 17 / 70);
  near(tea.higher, 69 / 70);
  near(tea.twoSided, 34 / 70);
  // All solved against none: one arrangement out of C(6,3) = 20, and out of C(10,5) = 252.
  near(fisherExact(3, 3, 0, 3).lower, 1 / 20);
  near(fisherExact(3, 3, 0, 3).smallest, 1 / 20);
  near(fisherExact(5, 5, 0, 5).lower, 1 / 252);
  near(fisherExact(0, 5, 5, 5).higher, 1 / 252);
  // Unequal trial counts, 3 of 3 against 1 of 2: the single miss lands among the candidate's 2 trials in 2 of 5 layouts.
  near(fisherExact(3, 3, 1, 2).lower, 2 / 5);
  assert.deepEqual(fisherExact(2, 3, 2, 3).lower, fisherExact(2, 3, 2, 3).higher);
  assert.equal(fisherExact(3, 3, 3, 3).lower, 1);
});

test('the paired sign-flip test is exact and agrees with full enumeration', () => {
  const thirds = (xs: number[]) => xs.map((num) => ({ num, den: 3 }));
  // The published runs: four tasks fell, by 2, 1, 1 and 1 trials of 3, and eight did not move.
  // Only the flip that leaves all four negative reaches the observed total: 1 of 16 one-sided, 2 of 16 two-sided.
  const stored = signFlipExact(thirds([-2, -1, -1, -1, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual([stored.lower, stored.twoSided, stored.higher, stored.exact], [1 / 16, 1 / 8, 1, true]);
  assert.equal(stored.smallest, 1 / 2 ** 12);
  assert.equal(signFlipExact(thirds([-3, -3, -3, -3, -3, -3, -3, -3])).lower, 1 / 256);
  // Mixed trial counts: -1/2 and +1/3 can sum to -5/6, -1/6, 1/6 or 5/6, and -1/6 was observed.
  const mixed = signFlipExact([{ num: -1, den: 2 }, { num: 1, den: 3 }]);
  assert.deepEqual([mixed.lower, mixed.higher, mixed.twoSided], [0.5, 0.75, 1]);
  assert.deepEqual(signFlipExact(thirds([0, 0, 0])), { lower: 1, higher: 1, twoSided: 1, smallest: 1 / 8, exact: true });
  // Far past what enumeration could reach, and still exact.
  near(signFlipExact(thirds(Array.from({ length: 60 }, () => -1))).lower, 2 ** -60, 1e-30);
  // Against the bench's older test, which lists every flip one by one.
  const random = mulberry32(7);
  for (let round = 0; round < 40; round++) {
    const n = 1 + Math.floor(random() * 11);
    const a = Array.from({ length: n }, () => Math.floor(random() * 4)), b = Array.from({ length: n }, () => Math.floor(random() * 4));
    const rates = (xs: number[]) => new Map(xs.map((x, i) => [`t${i}`, x / 3]));
    near(signFlipExact(a.map((x, i) => ({ num: b[i]! - x, den: 3 }))).twoSided, comparePaired(rates(b), rates(a))!.pValue);
  }
});

test('the report keeps an exact p-value past the number of tasks it can list flip by flip', () => {
  // 17 tasks with mixed trial counts. Sixths are whole numbers here, so every flip can be counted without rounding.
  const random = mulberry32(11);
  const sixths = Array.from({ length: 17 }, () => [Math.floor(random() * 4) * 2, Math.floor(random() * 3) * 3] as const);
  const a = new Map(sixths.map(([x], i) => [`t${i}`, x / 6])), b = new Map(sixths.map(([, y], i) => [`t${i}`, y / 6]));
  const diffs = sixths.map(([x, y]) => x - y);
  const observed = Math.abs(diffs.reduce((sum, d) => sum + d, 0));
  let hits = 0;
  for (let mask = 0; mask < 2 ** 17; mask++) if (Math.abs(diffs.reduce((sum, d, i) => sum + ((mask >> i) & 1 ? -d : d), 0)) >= observed) hits++;
  const result = comparePaired(a, b)!;
  assert.equal(result.tasks, 17);
  near(result.pValue, hits / 2 ** 17, 1e-12);
  // The same answer whatever the seed, which a sampled p-value would not give.
  assert.equal(comparePaired(a, b, 5000, 99)!.pValue, result.pValue);
});

test('Clopper-Pearson intervals and the Holm correction match known values', () => {
  const seven = clopperPearson(7, 20);
  near(seven.low, 0.1539, 5e-5);
  near(seven.high, 0.5922, 5e-5);
  // At the edges the interval has a closed form: the rate at which n straight results has probability 2.5%.
  assert.equal(clopperPearson(0, 10).low, 0);
  near(clopperPearson(0, 10).high, 1 - 0.025 ** (1 / 10), 1e-9);
  near(clopperPearson(36, 36).low, 0.025 ** (1 / 36), 1e-9);
  assert.equal(clopperPearson(36, 36).high, 1);
  near(clopperPearson(1, 2).low, 1 - Math.sqrt(0.975), 1e-9);
  near(clopperPearson(1, 2).high, Math.sqrt(0.975), 1e-9);
  assert.deepEqual(clopperPearson(0, 0), { low: 0, high: 1 });
  holm([0.01, 0.04, 0.03]).forEach((p, i) => near(p, [0.03, 0.06, 0.06][i]!));
  assert.deepEqual(holm([0.5, 0.9]), [1, 1]);
});
