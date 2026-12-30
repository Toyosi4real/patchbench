export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  return h >>> 0;
}

export interface Interval { low: number; high: number }
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const at = (s.length - 1) * q;
  const lo = Math.floor(at);
  return s[lo]! + (s[Math.ceil(at)]! - s[lo]!) * (at - lo);
}

/** 95% Wilson score interval. Unlike the normal approximation it behaves at 0% and 100%. */
export function wilson(successes: number, n: number, z = 1.959964): Interval {
  if (n === 0) return { low: 0, high: 1 };
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export interface PairedComparison { tasks: number; difference: number; interval: Interval; pValue: number }

/**
 * Compare two models on the tasks they share. Repeat trials of one task are not
 * independent, so the task is the unit: we resample tasks for the interval and
 * flip the sign of whole-task differences for the p-value.
 */
export function comparePaired(a: Map<string, number>, b: Map<string, number>, resamples = 5000, seed = 1): PairedComparison | null {
  const diffs = [...a].flatMap(([task, rate]) => (b.has(task) ? [rate - b.get(task)!] : []));
  const n = diffs.length;
  if (n === 0) return null;
  const observed = mean(diffs);
  const random = mulberry32(seed);
  const boots = Array.from({ length: resamples }, () => mean(diffs.map(() => diffs[Math.floor(random() * n)]!)));
  const extreme = (signed: number): boolean => Math.abs(signed) >= Math.abs(observed) - 1e-12;
  let pValue: number;
  // A solve rate is a count over a few trials, so each difference is a fraction that can be recovered exactly.
  const fractions = diffs.map((d) => { const den = Array.from({ length: 1000 }, (_, i) => i + 1).find((k) => Math.abs(d * k - Math.round(d * k)) < 1e-9); return den ? { num: Math.round(d * den), den } : null; });
  if (n <= 14) {
    let hits = 0;
    for (let mask = 0; mask < 2 ** n; mask++) if (extreme(mean(diffs.map((d, i) => ((mask >> i) & 1 ? -d : d))))) hits++;
    pValue = hits / 2 ** n;
  } else if (fractions.every((f) => f !== null)) {
    // Too many tasks to list every flip, so the same exact test is worked out one task at a time.
    pValue = signFlipExact(fractions).twoSided;
  } else {
    let hits = 1;
    for (let i = 0; i < resamples; i++) if (extreme(mean(diffs.map((d) => (random() < 0.5 ? -d : d))))) hits++;
    pValue = hits / (resamples + 1);
  }
  return { tasks: n, difference: observed, interval: { low: quantile(boots, 0.025), high: quantile(boots, 0.975) }, pValue };
}

const logFactorials = [0];
const logFactorial = (n: number): number => {
  for (let i = logFactorials.length; i <= n; i++) logFactorials.push(logFactorials[i - 1]! + Math.log(i));
  return logFactorials[n]!;
};
const choose = (n: number, k: number): number => (k < 0 || k > n ? 0 : Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k)));

export interface ExactTest {
  /** Chance of a result at least this far below what no change predicts. */
  lower: number;
  /** Chance of a result at least this far above it. */
  higher: number;
  twoSided: number;
  /** The smallest p-value any result of this size could have produced. */
  smallest: number;
}

/**
 * Fisher's exact test for one task: `before` solved a of n trials, `after` solved b of m.
 * If nothing changed, the a + b solves fall among the n + m trials at random, so the
 * number landing in `after` follows a hypergeometric distribution. No approximation is involved.
 */
export function fisherExact(a: number, n: number, b: number, m: number): ExactTest {
  const solved = a + b;
  const total = choose(n + m, m);
  const chance = (x: number): number => (choose(solved, x) * choose(n + m - solved, m - x)) / total;
  let lower = 0, higher = 0, twoSided = 0;
  for (let x = Math.max(0, solved - n); x <= Math.min(m, solved); x++) {
    const p = chance(x);
    if (x <= b) lower += p;
    if (x >= b) higher += p;
    if (p <= chance(b) * (1 + 1e-9)) twoSided += p;
  }
  return { lower: Math.min(1, lower), higher: Math.min(1, higher), twoSided: Math.min(1, twoSided), smallest: 1 / total };
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * Exact paired sign-flip test across tasks. Each task contributes the change in its solve
 * rate, given as a fraction. If the two runs were interchangeable, every task's change was
 * as likely to have the opposite sign, so the observed total is compared with all 2^n ways
 * of flipping signs. The changes are scaled to whole numbers and the distribution of their
 * signed sum is built one task at a time, which is exact for any number of tasks.
 * The task is the unit, so repeat trials of one task are never counted as separate evidence.
 */
export function signFlipExact(changes: { num: number; den: number }[]): ExactTest & { exact: boolean } {
  const scale = changes.reduce((l, c) => (l / gcd(l, c.den)) * c.den, 1);
  const steps = changes.map((c) => Math.round((c.num * scale) / c.den));
  const moved = steps.filter((s) => s !== 0).map(Math.abs);
  const smallest = 1 / 2 ** changes.length;
  if (!moved.length) return { lower: 1, higher: 1, twoSided: 1, smallest, exact: true };
  const unit = moved.reduce(gcd);
  const sizes = moved.map((s) => s / unit);
  const reach = sizes.reduce((a, b) => a + b, 0);
  const observed = steps.reduce((a, b) => a + b, 0) / unit;
  let lower = 0, higher = 0, twoSided = 0;
  const count = (sum: number, p: number): void => {
    if (sum <= observed) lower += p;
    if (sum >= observed) higher += p;
    if (Math.abs(sum) >= Math.abs(observed)) twoSided += p;
  };
  if (reach * sizes.length > 5e7) {
    // Only reached with hundreds of tasks and awkward trial counts. Reported as an estimate, never as exact.
    const random = mulberry32(seedFrom(sizes.join()));
    const draws = 200_000;
    count(observed, 1 / (draws + 1));
    for (let i = 0; i < draws; i++) count(sizes.reduce((sum, s) => sum + (random() < 0.5 ? s : -s), 0), 1 / (draws + 1));
    return { lower, higher, twoSided, smallest, exact: false };
  }
  let sums = new Float64Array(2 * reach + 1);
  sums[reach] = 1;
  for (const s of sizes) {
    const next = new Float64Array(sums.length);
    for (let i = 0; i < sums.length; i++) {
      if (sums[i] === 0) continue;
      next[i + s]! += sums[i]! / 2;
      next[i - s]! += sums[i]! / 2;
    }
    sums = next;
  }
  sums.forEach((p, i) => { if (p > 0) count(i - reach, p); });
  return { lower: Math.min(1, lower), higher: Math.min(1, higher), twoSided: Math.min(1, twoSided), smallest, exact: true };
}

/**
 * Clopper-Pearson interval for a proportion, found from the binomial distribution itself.
 * It never undercovers, and unlike a bootstrap it stays honest at 0 of n and n of n:
 * 36 solved of 36 still leaves room for a true rate as low as 90%.
 */
export function clopperPearson(successes: number, n: number, confidence = 0.95): Interval {
  if (n === 0) return { low: 0, high: 1 };
  const tail = (1 - confidence) / 2;
  const atMost = (x: number, p: number): number => {
    let sum = 0;
    for (let k = 0; k <= x; k++) sum += Math.exp(logFactorial(n) - logFactorial(k) - logFactorial(n - k) + k * Math.log(p) + (n - k) * Math.log1p(-p));
    return sum;
  };
  const solve = (tooLow: (p: number) => boolean): number => {
    let lo = 0, hi = 1;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (tooLow(mid)) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  };
  return {
    low: successes === 0 ? 0 : solve((p) => 1 - atMost(successes - 1, p) < tail),
    high: successes === n ? 1 : solve((p) => atMost(successes, p) > tail),
  };
}

/** Holm's correction: p-values adjusted for having looked at several tasks, without assuming they are independent. */
export function holm(pValues: number[]): number[] {
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(pValues.length);
  let floor = 0;
  order.forEach(({ p, i }, rank) => { floor = Math.max(floor, Math.min(1, p * (pValues.length - rank))); adjusted[i] = floor; });
  return adjusted;
}
