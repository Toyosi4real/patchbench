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
  if (n <= 14) {
    let hits = 0;
    for (let mask = 0; mask < 2 ** n; mask++) if (extreme(mean(diffs.map((d, i) => ((mask >> i) & 1 ? -d : d))))) hits++;
    pValue = hits / 2 ** n;
  } else {
    let hits = 1;
    for (let i = 0; i < resamples; i++) if (extreme(mean(diffs.map((d) => (random() < 0.5 ? -d : d))))) hits++;
    pValue = hits / (resamples + 1);
  }
  return { tasks: n, difference: observed, interval: { low: quantile(boots, 0.025), high: quantile(boots, 0.975) }, pValue };
}
