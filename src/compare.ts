import fs from 'node:fs/promises';
import path from 'node:path';
import { Journal, latestAttempts, parseResults, type Manifest } from './journal.ts';
import { embedJson, isScored, pEquals, ratePercent } from './report.ts';
import { clopperPearson, fisherExact, holm, quantile, signFlipExact, type Interval } from './stats.ts';
import { PROJECT_ROOT } from './tasks.ts';
import type { TrialResult } from './types.ts';

/** One stored run: a run folder with its manifest, or a bare results file that has none. */
export interface Source { label: string; path: string; manifest: Manifest | null; results: TrialResult[] }
/** A side of the comparison. It may be spread over several sources, such as a run per task set. */
export interface Side { label: string; sources: Source[] }

export interface CompareOptions {
  baselineModel?: string;
  candidateModel?: string;
  /** A regression or improvement is called only below this p-value. */
  alpha: number;
  /** Percentage points of solve rate the candidate may lose before a supported drop fails the gate. */
  maxDrop: number;
  /** An all-clear is given only when a drop larger than this many points is ruled out. */
  clearWithin: number;
}
export const COMPARE_DEFAULTS: CompareOptions = { alpha: 0.05, maxDrop: 0, clearWithin: 10 };

export type Movement = 'regressed' | 'improved' | 'unchanged' | 'lower' | 'higher';
export type Verdict = 'regression' | 'inconclusive' | 'holds' | 'improved' | 'incomparable';
export type Mark = 'solved' | 'miss' | 'none';

export interface TaskSide { solved: number; scored: number; unscored: number; marks: Mark[]; medianSeconds: number | null; costUsd: number | null }
export interface TaskMovement {
  taskId: string;
  title: string;
  difficulty: string | null;
  baseline: TaskSide;
  candidate: TaskSide;
  /** Candidate solve rate minus baseline solve rate. */
  difference: number;
  /** Fisher's exact test, one-sided each way, then corrected for the number of tasks examined. */
  pLower: number;
  pHigher: number;
  pLowerAdjusted: number;
  pHigherAdjusted: number;
  movement: Movement;
  /** Tests that failed in the candidate and never in the baseline. */
  newFailures: { name: string; trials: number }[];
}

export interface SideSummary {
  modelId: string;
  model: string | null;
  solved: number;
  scored: number;
  unscored: number;
  /** Mean of the per-task solve rates, as in the main report. */
  rate: number | null;
  costUsd: number | null;
  costPerSolve: number | null;
  medianSeconds: number | null;
}

export interface PairReport {
  baseline: SideSummary;
  candidate: SideSummary;
  tasks: TaskMovement[];
  excluded: { taskId: string; title: string; reason: string }[];
  /** Differences that weaken the comparison. */
  warnings: string[];
  /** Differences worth knowing that do not. */
  notes: string[];
  overall: {
    tasks: number; fell: number; rose: number;
    difference: number; interval: Interval;
    pLower: number; pHigher: number; pTwoSided: number;
    /** False only when the test had to be estimated by sampling. */
    exact: boolean;
  } | null;
  verdict: Verdict;
  headline: string;
  explanation: string;
  /** What this amount of data could never show, whatever the results. */
  limits: string[];
}

export interface CompareReport {
  version: 1;
  createdAt: string;
  baseline: string;
  candidate: string;
  options: Pick<CompareOptions, 'alpha' | 'maxDrop' | 'clearWithin'>;
  method: string[];
  pairs: PairReport[];
  verdict: Verdict;
  headline: string;
}

const SEVERITY: Verdict[] = ['improved', 'holds', 'inconclusive', 'incomparable', 'regression'];

const pct = (x: number | null): string => (x === null ? 'n/a' : ratePercent(x));
const whole = (x: number): number => Math.round(Math.abs(x) * 100);
const points = (x: number): string => `${x > 0 ? '+' : x < 0 ? '-' : ''}${whole(x)}`;
const many = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
export const pValue = (p: number): string => (p < 0.001 ? '< 0.001' : p.toFixed(3));
const dollars = (x: number | null): string => (x === null ? 'n/a' : x === 0 ? '$0' : x < 0.1 ? `$${x.toFixed(3)}` : `$${x.toFixed(2)}`);
const seconds = (x: number | null): string => (x === null ? 'n/a' : `${x.toFixed(1)}s`);
/** 95%, or 99.9% where rounding to a whole number would claim the certainty of 100%. */
const confidenceOf = (alpha: number): string => `${Number(((1 - alpha) * 100).toPrecision(alpha < 0.01 ? 6 : 3))}%`;
const list = (items: string[], limit = 4): string => (items.length <= limit ? items.join(', ') : `${items.slice(0, limit).join(', ')} and ${items.length - limit} more`);

async function loadSource(ref: string): Promise<Source> {
  const stat = await fs.stat(ref).catch(() => null);
  if (stat?.isFile()) {
    const results = latestAttempts(parseResults(await fs.readFile(ref, 'utf8')));
    if (!results.length) throw new Error(`${ref} holds no trial results.`);
    // The results file of a run folder still has its manifest beside it.
    const manifest = path.basename(ref) === 'results.jsonl' ? await new Journal(path.dirname(ref)).manifest().catch(() => null) : null;
    return { label: manifest?.runId ?? path.basename(ref, path.extname(ref)), path: path.resolve(manifest ? path.dirname(ref) : ref), manifest, results };
  }
  const exists = (dir: string): Promise<boolean> => fs.stat(path.join(dir, 'manifest.json')).then(() => true, () => false);
  const named = /^[\w.-]+$/.test(ref) ? path.join(PROJECT_ROOT, 'runs', ref) : null;
  const dir = stat?.isDirectory() && await exists(ref) ? ref : named && await exists(named) ? named : null;
  if (!dir) throw new Error(`No run or results file was found for "${ref}". Give a run name, a run folder or a .jsonl results file.`);
  const journal = new Journal(dir);
  const manifest = await journal.manifest();
  return { label: manifest.runId, path: path.resolve(dir), manifest, results: await journal.results() };
}

/** Reads one side. Several sources are joined with commas, for results kept as one run per task set. */
export async function loadSide(refs: string): Promise<Side> {
  const names = refs.split(',').map((r) => r.trim()).filter(Boolean);
  if (!names.length) throw new Error('compare needs a baseline and a candidate: compare <baseline> <candidate>');
  const sources = await Promise.all(names.map(loadSource));
  return { label: sources.map((s) => s.label).join(' + '), sources };
}

const modelsOf = (side: Side): string[] => [...new Set(side.sources.flatMap((s) => [...(s.manifest?.config.models.map((m) => m.id) ?? []), ...s.results.map((r) => r.modelId)]))];

function pickModel(side: Side, wanted: string, which: string): string {
  const ids = modelsOf(side);
  if (ids.includes(wanted)) return wanted;
  const close = ids.filter((id) => id.includes(wanted));
  if (close.length === 1) return close[0]!;
  throw new Error(`${which} model "${wanted}" ${close.length ? 'matches more than one model' : 'was not found'} in ${side.label}. Models there: ${ids.join(', ')}`);
}

/** Which model in the baseline is compared with which in the candidate. */
export function pairModels(baseline: Side, candidate: Side, options: Pick<CompareOptions, 'baselineModel' | 'candidateModel'>): [string, string][] {
  const before = modelsOf(baseline), after = modelsOf(candidate);
  const sameData = baseline.sources.length === candidate.sources.length && baseline.sources.every((s) => candidate.sources.some((c) => c.path === s.path));
  if (options.baselineModel || options.candidateModel) {
    const a = options.baselineModel ? pickModel(baseline, options.baselineModel, 'Baseline') : null;
    const b = options.candidateModel ? pickModel(candidate, options.candidateModel, 'Candidate') : null;
    // The side left unnamed is its only model, or else the model of the same name.
    const other = (ids: string[], side: Side, named: string, flag: string): string => {
      if (ids.length === 1) return ids[0]!;
      if (ids.includes(named) && !sameData) return named;
      throw new Error(`${side.label} has ${ids.length} models, so ${flag} is needed. Models there: ${ids.join(', ')}`);
    };
    const pair: [string, string] = [a ?? other(before, baseline, b!, '--baseline-model'), b ?? other(after, candidate, a!, '--candidate-model')];
    if (sameData && pair[0] === pair[1]) throw new Error('Baseline and candidate are the same model in the same run, so there is nothing to compare.');
    return [pair];
  }
  if (sameData) throw new Error(`Baseline and candidate are the same run. To compare two models inside it, name them with --baseline-model and --candidate-model. Models there: ${before.join(', ')}`);
  const shared = before.filter((id) => after.includes(id));
  if (shared.length) return shared.map((id) => [id, id]);
  if (before.length === 1 && after.length === 1) return [[before[0]!, after[0]!]];
  throw new Error(`The runs share no model name. Say which to compare with --baseline-model and --candidate-model.\n  ${baseline.label}: ${before.join(', ')}\n  ${candidate.label}: ${after.join(', ')}`);
}

interface TaskView { source: Source; title: string; difficulty: string | null; hash: string | null; results: TrialResult[] }

/** What one side knows about each task for one model. A task split across two sources could mix versions, so it is refused. */
function tasksOf(side: Side, modelId: string): Map<string, TaskView> {
  const tasks = new Map<string, TaskView>();
  for (const source of side.sources) {
    const mine = source.results.filter((r) => r.modelId === modelId);
    const listed = source.manifest?.tasks ?? [];
    for (const id of new Set([...listed.map((t) => t.id), ...mine.map((r) => r.taskId)])) {
      if (tasks.has(id)) throw new Error(`Task ${id} appears in both ${tasks.get(id)!.source.label} and ${source.label}. Give each task from one source only.`);
      const meta = listed.find((t) => t.id === id);
      tasks.set(id, { source, title: meta?.title ?? id, difficulty: meta?.difficulty ?? null, hash: meta?.hash ?? null, results: mine.filter((r) => r.taskId === id).sort((a, b) => a.trial - b.trial) });
    }
  }
  return tasks;
}

function taskSide(results: TrialResult[]): TaskSide {
  const scored = results.filter(isScored);
  return {
    solved: scored.filter((r) => r.outcome === 'solved').length, scored: scored.length, unscored: results.length - scored.length,
    marks: results.map((r) => (!isScored(r) ? 'none' : r.outcome === 'solved' ? 'solved' : 'miss')),
    medianSeconds: scored.length ? quantile(scored.map((r) => r.durationMs), 0.5) / 1000 : null,
    costUsd: scored.length && scored.every((r) => r.costUsd !== null) ? scored.reduce((sum, r) => sum + r.costUsd!, 0) : null,
  };
}

function summarise(modelId: string, model: string | null, views: TaskView[]): SideSummary {
  const all = views.flatMap((v) => v.results);
  const scored = all.filter(isScored);
  const solved = scored.filter((r) => r.outcome === 'solved').length;
  const rates = views.map((v) => taskSide(v.results)).filter((t) => t.scored > 0).map((t) => t.solved / t.scored);
  const costUsd = scored.length && scored.every((r) => r.costUsd !== null) ? scored.reduce((sum, r) => sum + r.costUsd!, 0) : null;
  return {
    modelId, model, solved, scored: scored.length, unscored: all.length - scored.length,
    rate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
    costUsd, costPerSolve: costUsd === null || solved === 0 ? null : costUsd / solved,
    medianSeconds: scored.length ? quantile(scored.map((r) => r.durationMs), 0.5) / 1000 : null,
  };
}

/** Settings that change what a trial is. A difference is reported, never silently averaged over. */
const HARNESS_SETTINGS = ['maxSteps', 'trialTimeoutSec', 'commandTimeoutSec'] as const;

function comparePair(baseline: Side, candidate: Side, baseId: string, candId: string, options: CompareOptions): PairReport {
  const before = tasksOf(baseline, baseId), after = tasksOf(candidate, candId);
  const excluded: PairReport['excluded'] = [];
  const kept: { id: string; b: TaskView; c: TaskView }[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(id), c = after.get(id);
    const title = (b ?? c)!.title;
    const drop = (reason: string): void => void excluded.push({ taskId: id, title, reason });
    const idle = (v: TaskView, side: string): string => (v.results.length ? `none of its ${many(v.results.length, 'trial')} in the ${side} could be scored` : `it was not attempted in the ${side}`);
    if (!c) drop('it is only in the baseline');
    else if (!b) drop('it is only in the candidate');
    else if (b.hash && c.hash && b.hash !== c.hash) drop(`the task itself changed between the runs (version ${b.hash.slice(0, 8)} against ${c.hash.slice(0, 8)})`);
    else if (!b.results.some(isScored)) drop(idle(b, 'baseline'));
    else if (!c.results.some(isScored)) drop(idle(c, 'candidate'));
    else kept.push({ id, b, c });
  }

  const warnings: string[] = [], notes: string[] = [];
  const blind = ([[baseline, 'baseline'], [candidate, 'candidate']] as const).map(([side, label]) =>
    ({ label, names: side.sources.filter((source) => !source.manifest && kept.some((k) => (label === 'baseline' ? k.b : k.c).source === source)).map((source) => source.label) })).filter((x) => x.names.length);
  if (blind.length) {
    const names = [...new Set(blind.flatMap((x) => x.names))];
    warnings.push(`Task versions and harness settings could not be checked for ${blind.length === 2 ? 'either run' : `the ${blind[0]!.label}`}: ${names.join(' and ')} ${names.length === 1 ? 'is a bare results file' : 'are bare results files'} with no manifest.`);
  }
  const specOf = (source: Source, id: string) => source.manifest?.config.models.find((m) => m.id === id) ?? null;
  const differ = new Map<string, string[]>();
  const seen = (text: string, task: string): void => void differ.set(text, [...(differ.get(text) ?? []), task]);
  for (const { id, b, c } of kept) {
    const m = b.source.manifest, n = c.source.manifest;
    if (m && n) {
      if (m.version !== n.version) seen(`warn:The result format differs (version ${m.version} against ${n.version})`, id);
      for (const key of HARNESS_SETTINGS) if (m.config[key] !== n.config[key]) seen(`warn:Harness setting ${key} differs: ${m.config[key]} in the baseline, ${n.config[key]} in the candidate`, id);
      if (m.config.concurrency !== n.config.concurrency) seen(`note:Trials ran ${m.config.concurrency} at a time in the baseline and ${n.config.concurrency} in the candidate, which can shift times`, id);
      if (m.platform !== n.platform) seen(`warn:The runs were made on different systems (${m.platform} against ${n.platform})`, id);
      if (m.node.split('.')[0] !== n.node.split('.')[0]) seen(`note:The runs used different Node versions (${m.node} against ${n.node})`, id);
      const x = specOf(b.source, baseId), y = specOf(c.source, candId);
      if (x && y) {
        if (x.provider !== y.provider) seen(`warn:The setups differ (${x.provider} against ${y.provider}), so part of any change comes from the prompt and tools, not the model`, id);
        if (x.model !== y.model) seen(`note:Under test: model ${x.model} in the baseline, ${y.model} in the candidate`, id);
        if ((x.effort ?? 'default') !== (y.effort ?? 'default')) seen(`note:Under test: effort ${x.effort ?? 'default'} in the baseline, ${y.effort ?? 'default'} in the candidate`, id);
        if (JSON.stringify([x.baseUrl, x.extraBody]) !== JSON.stringify([y.baseUrl, y.extraBody])) seen('warn:The models were reached through different endpoints or request settings', id);
        if (JSON.stringify(x.pricing) !== JSON.stringify(y.pricing) && x.model === y.model) seen('note:The price lists differ, so costs are not like for like', id);
      }
    }
  }
  for (const [text, where] of differ) (text.startsWith('warn:') ? warnings : notes).push(`${text.slice(5)}${where.length === kept.length ? '' : ` (on ${list(where)})`}.`);

  const rate = (t: TaskSide): number => t.solved / t.scored;
  // The largest drops come first, since they are what a reader is looking for.
  const sides = kept.map(({ id, b, c }) => ({ id, b, c, x: taskSide(b.results), y: taskSide(c.results) })).sort((s, t) => (rate(s.y) - rate(s.x)) - (rate(t.y) - rate(t.x)));
  const uneven = sides.filter((s) => s.x.scored !== s.y.scored);
  if (uneven.length) warnings.push(`The number of scored trials differs on ${uneven.length === sides.length ? 'every task' : list(uneven.map((s) => s.id))} (for example ${uneven[0]!.x.scored} against ${uneven[0]!.y.scored} on ${uneven[0]!.id}). The tests allow for this, but the side with fewer trials limits what can be shown.`);
  const lost = sides.reduce((n, s) => n + s.x.unscored + s.y.unscored, 0);
  if (lost) notes.push(`${many(lost, 'trial')} could not be scored, for example after a provider error, and ${lost === 1 ? 'is' : 'are'} left out (${sides.reduce((n, s) => n + s.x.unscored, 0)} in the baseline, ${sides.reduce((n, s) => n + s.y.unscored, 0)} in the candidate).`);

  const fisher = sides.map((s) => fisherExact(s.x.solved, s.x.scored, s.y.solved, s.y.scored));
  const lowerAdjusted = holm(fisher.map((f) => f.lower)), higherAdjusted = holm(fisher.map((f) => f.higher));
  const tasks = sides.map((s, i): TaskMovement => {
    const difference = rate(s.y) - rate(s.x);
    const failedIn = (results: TrialResult[]): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const r of results.filter(isScored)) for (const t of r.tests) if (!t.passed) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
      return counts;
    };
    const was = failedIn(s.b.results);
    return {
      taskId: s.id, title: s.c.title === s.id ? s.b.title : s.c.title, difficulty: s.c.difficulty ?? s.b.difficulty, baseline: s.x, candidate: s.y, difference,
      pLower: fisher[i]!.lower, pHigher: fisher[i]!.higher, pLowerAdjusted: lowerAdjusted[i]!, pHigherAdjusted: higherAdjusted[i]!,
      movement: difference < 0 && lowerAdjusted[i]! < options.alpha && -difference * 100 > options.maxDrop + 1e-9 ? 'regressed'
        : difference > 0 && higherAdjusted[i]! < options.alpha ? 'improved' : difference === 0 ? 'unchanged' : difference < 0 ? 'lower' : 'higher',
      newFailures: [...failedIn(s.c.results)].filter(([name]) => !was.has(name)).map(([name, trials]) => ({ name, trials })),
    };
  });

  const modelName = (side: Side, id: string): string | null => side.sources.map((s) => specOf(s, id)?.model).find(Boolean) ?? null;
  const base = summarise(baseId, modelName(baseline, baseId), kept.map((k) => k.b));
  const cand = summarise(candId, modelName(candidate, candId), kept.map((k) => k.c));
  if (!tasks.length) {
    return {
      baseline: base, candidate: cand, tasks, excluded, warnings, notes, overall: null, verdict: 'incomparable', limits: [],
      headline: 'These runs cannot be compared',
      explanation: excluded.length ? `No task can be paired: all ${excluded.length} were left out, for the reasons listed.` : 'Neither run holds a scored trial for these models.',
    };
  }

  const test = signFlipExact(sides.map((s) => ({ num: s.y.solved * s.x.scored - s.x.solved * s.y.scored, den: s.x.scored * s.y.scored })));
  const difference = cand.rate! - base.rate!;
  // Each side's interval is taken at half the error rate, so the pair holds together at the stated confidence.
  const level = 1 - options.alpha / 2;
  const lo = clopperPearson(base.solved, base.scored, level), hi = clopperPearson(cand.solved, cand.scored, level);
  const interval = { low: Math.min(difference, hi.low - lo.high), high: Math.max(difference, hi.high - lo.low) };
  const fell = tasks.filter((t) => t.difference < 0).length, rose = tasks.filter((t) => t.difference > 0).length;
  const overall = { tasks: tasks.length, fell, rose, difference, interval, pLower: test.lower, pHigher: test.higher, pTwoSided: test.twoSided, exact: test.exact };

  const worse = tasks.filter((t) => t.movement === 'regressed');
  const overallDrop = test.lower < options.alpha && -difference * 100 > options.maxDrop + 1e-9;
  const verdict: Verdict = overallDrop || worse.length ? 'regression' : test.higher < options.alpha ? 'improved' : interval.low * 100 >= -options.clearWithin - 1e-9 ? 'holds' : 'inconclusive';

  const limits: string[] = [];
  if (1 / 2 ** tasks.length >= options.alpha) limits.push(`With ${many(tasks.length, 'shared task')}, the overall test cannot reach p < ${options.alpha} whatever the results: its smallest possible value is ${pValue(1 / 2 ** tasks.length)}.`);
  const best = Math.min(...fisher.map((f) => f.smallest));
  if (best * tasks.length >= options.alpha) {
    const trials = [...new Set(sides.flatMap((s) => [s.x.scored, s.y.scored]))].sort((a, b) => a - b);
    limits.push(`With ${trials.length === 1 ? trials[0] : `${trials[0]} to ${trials.at(-1)}`} trials a side, no single task can be called on its own: all solved against none gives p = ${pValue(best)} at best, before allowing for ${many(tasks.length, 'task')}.`);
  }

  const counts = `The candidate solved ${cand.solved} of ${many(cand.scored, 'trial')} and the baseline ${base.solved} of ${base.scored}, over ${many(tasks.length, 'shared task')}.`;
  const moved = `${many(fell, 'task')} fell and ${rose} rose`;
  const room = `a drop of up to ${whole(interval.low)} points`;
  const confidence = confidenceOf(options.alpha);
  let headline: string, explanation: string;
  if (verdict === 'regression' && overallDrop) {
    headline = `Regression: the solve rate fell from ${pct(base.rate)} to ${pct(cand.rate)}`;
    explanation = `${counts} ${moved}. If nothing had changed, a drop this consistent would be seen with ${pEquals(test.lower)}, which is below ${options.alpha}.${worse.length ? ` ${list(worse.map((t) => t.title))} also fell far enough to be called on ${worse.length === 1 ? 'its' : 'their'} own.` : ''}`;
  } else if (verdict === 'regression') {
    const t = worse[0]!;
    headline = worse.length === 1 ? `Regression: ${t.title} got worse` : `Regression: ${worse.length} tasks got worse`;
    explanation = `${counts} On ${t.title} the candidate solved ${t.candidate.solved} of ${t.candidate.scored} against ${t.baseline.solved} of ${t.baseline.scored} (${pEquals(t.pLowerAdjusted)} after allowing for ${many(tasks.length, 'task')}).${worse.length > 1 ? ` The same holds for ${list(worse.slice(1).map((w) => w.title))}.` : ''} Across all tasks the change is ${points(difference)} points.`;
  } else if (verdict === 'improved') {
    headline = `Improved: the solve rate rose from ${pct(base.rate)} to ${pct(cand.rate)}`;
    explanation = `${counts} ${many(rose, 'task')} rose and ${fell} fell. If nothing had changed, a rise this consistent would be seen with ${pEquals(test.higher)}.`;
  } else if (verdict === 'holds') {
    headline = 'No regression found';
    explanation = `${counts} A drop of more than ${whole(Math.min(0, interval.low))} points is ruled out at ${confidence} confidence, which is inside the ${options.clearWithin} point allowance.`;
  } else if (difference < 0) {
    const allowed = test.lower < options.alpha;
    headline = allowed ? `Not enough evidence: a ${whole(difference)} point drop, within the ${options.maxDrop} allowed` : `Not enough evidence: the ${whole(difference)} point drop could be chance`;
    explanation = `${counts} ${moved}, which chance alone would produce with ${pEquals(test.lower)}; ${allowed ? `that supports a drop, but one no larger than the ${options.maxDrop} points allowed` : `that is not below ${options.alpha}`}. It is not an all-clear either: ${room} is still consistent with these trials. More trials per task, or more tasks, would settle it.`;
  } else {
    headline = 'Not enough evidence to rule out a regression';
    explanation = `${counts} Nothing measurably got worse, but these trials are too few to exclude ${room}, and an all-clear needs that to be ${options.clearWithin} points or less. More trials per task, or more tasks, would settle it.`;
  }
  return { baseline: base, candidate: cand, tasks, excluded, warnings, notes, overall, verdict, headline, explanation, limits };
}

/** Pairs two stored runs task by task and decides whether the candidate got worse. Reads nothing and runs nothing. */
export function compareRuns(baseline: Side, candidate: Side, given: Partial<CompareOptions> = {}): CompareReport {
  const options = { ...COMPARE_DEFAULTS, ...given };
  if (!(options.alpha > 0 && options.alpha < 1)) throw new Error('--alpha must be between 0 and 1');
  if (!(options.maxDrop >= 0 && options.maxDrop <= 100)) throw new Error('--max-drop must be between 0 and 100 points');
  if (!(options.clearWithin >= 0 && options.clearWithin <= 100)) throw new Error('--clear-within must be between 0 and 100 points');
  const pairs = pairModels(baseline, candidate, options).map(([a, b]) => comparePair(baseline, candidate, a, b, options));
  const worst = pairs.reduce((a, b) => (SEVERITY.indexOf(b.verdict) > SEVERITY.indexOf(a.verdict) ? b : a));
  const confidence = confidenceOf(options.alpha);
  return {
    version: 1, createdAt: new Date().toISOString(), baseline: baseline.label, candidate: candidate.label,
    options: { alpha: options.alpha, maxDrop: options.maxDrop, clearWithin: options.clearWithin },
    method: [
      'Only tasks that both runs attempted, in the same version, are compared. Trials that could not run are left out on both sides.',
      `Overall: an exact paired sign-flip (permutation) test on each task's change in solve rate. If the runs were interchangeable, every task's change was equally likely to point the other way, so the observed total is ranked among all such flips. The task is the unit, so three tries at one task are not counted as three facts. One-sided, called below p = ${options.alpha}.`,
      `Per task: Fisher's exact test on solved and unsolved trials, one-sided, with Holm's correction for the number of tasks examined.`,
      `Size of the change: the difference between two exact (Clopper-Pearson) binomial intervals, which holds at ${confidence} confidence or better and stays honest when every trial was solved.`,
      `The gate fails when a drop is supported by either test and is larger than ${options.maxDrop} points. An all-clear is given only when a drop of more than ${options.clearWithin} points is ruled out; anything between is reported as not enough evidence. The overall test and the per-task tests are each held to that p-value separately. Cost and time changes are described, not tested.`,
    ],
    pairs, verdict: worst.verdict,
    headline: pairs.length === 1 ? worst.headline : `${worst.headline} (${worst.candidate.modelId})`,
  };
}

/** 0 passes the gate, 1 is a supported regression, 2 means nothing could be compared, 3 is too little evidence when evidence was required. */
export function exitCode(report: CompareReport, requireEvidence = false): number {
  if (report.pairs.some((p) => p.verdict === 'regression')) return 1;
  if (report.pairs.some((p) => p.verdict === 'incomparable')) return 2;
  return requireEvidence && report.pairs.some((p) => p.verdict === 'inconclusive') ? 3 : 0;
}

const MOVES: Record<Movement, string> = { regressed: 'regressed', improved: 'improved', unchanged: 'no change', lower: 'lower, not proven', higher: 'higher, not proven' };
const STAMPS: Record<Verdict, string> = { regression: 'FAIL', inconclusive: 'UNSURE', holds: 'PASS', improved: 'PASS', incomparable: 'NO DATA' };
const ratio = (before: number | null, after: number | null): string => (before && after ? `${after / before >= 10 ? Math.round(after / before) : (after / before).toFixed(2)}x` : '');
const taskP = (t: TaskMovement): string => (t.difference === 0 ? '' : pValue(t.difference < 0 ? t.pLower : t.pHigher));
const subject = (p: PairReport): string => (p.baseline.modelId === p.candidate.modelId ? p.baseline.modelId : `${p.baseline.modelId} -> ${p.candidate.modelId}`);

function summaryRows(p: PairReport, alpha: number): string[][] {
  const o = p.overall!;
  // Taken from the rounded figures shown beside it, so the three always add up.
  const delta = (a: number | null, b: number | null, unit: string): string => (a === null || b === null ? '' : `${Number(b.toFixed(1)) >= Number(a.toFixed(1)) ? '+' : '-'}${Math.abs(Number(b.toFixed(1)) - Number(a.toFixed(1))).toFixed(1)}${unit}`);
  return [
    ['Solve rate', pct(p.baseline.rate), pct(p.candidate.rate), `${points(o.difference)} points (${confidenceOf(alpha)} interval ${points(o.interval.low)} to ${points(o.interval.high)})`],
    ['Cost per solve', dollars(p.baseline.costPerSolve), dollars(p.candidate.costPerSolve), ratio(p.baseline.costPerSolve, p.candidate.costPerSolve)],
    ['Median time', seconds(p.baseline.medianSeconds), seconds(p.candidate.medianSeconds), delta(p.baseline.medianSeconds, p.candidate.medianSeconds, 's')],
  ];
}

const comparability = (p: PairReport): string[] => [
  ...p.excluded.map((e) => `Left out: ${e.taskId}, because ${e.reason}.`), ...p.warnings.map((w) => `Caution: ${w}`), ...p.notes.map((n) => `Note: ${n}`),
];

export function textCompare(report: CompareReport): string {
  const lines = [`Baseline:  ${report.baseline}`, `Candidate: ${report.candidate}`];
  for (const p of report.pairs) {
    lines.push('', p.baseline.modelId === p.candidate.modelId ? p.baseline.modelId : `${p.baseline.modelId} (baseline) -> ${p.candidate.modelId} (candidate)`, `${STAMPS[p.verdict]}  ${p.headline}`, `  ${p.explanation}`);
    if (p.overall) {
      const rows = [['Task', 'Baseline', 'Candidate', 'Change', 'p (exact)', 'Reading'], ...p.tasks.map((t) => [t.taskId, `${t.baseline.solved}/${t.baseline.scored}`, `${t.candidate.solved}/${t.candidate.scored}`, points(t.difference), taskP(t), MOVES[t.movement]]), ...summaryRows(p, report.options.alpha).map((r) => [r[0]!, r[1]!, r[2]!, r[3]!, '', ''])];
      const widths = rows[0]!.map((_, i) => (i === 3 ? Math.max(...rows.slice(0, p.tasks.length + 1).map((r) => r[i]!.length)) : Math.max(...rows.map((r) => r[i]!.length))));
      const render = (r: string[]): string => `  ${r.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()}`;
      lines.push('', ...rows.slice(0, p.tasks.length + 1).map(render), '', ...rows.slice(p.tasks.length + 1).map(render));
      lines.push('', `  Overall test: ${p.overall.fell} down and ${p.overall.rose} up of ${many(p.overall.tasks, 'task')}, ${pEquals(p.overall.pLower)} one-sided for a drop (two-sided ${pValue(p.overall.pTwoSided)}${p.overall.exact ? '' : ', estimated by sampling'}).`);
    }
    const checks = [...comparability(p), ...p.limits.map((l) => `Limit: ${l}`)];
    lines.push('', ...(checks.length ? checks : ['Comparable: same tasks, same task versions and same harness settings on both sides.']).map((c) => `  ${c}`));
  }
  return lines.join('\n');
}

/** A summary sized for a pull-request comment: the verdict first, detail folded away. */
export function markdownCompare(report: CompareReport): string {
  const cell = (text: string): string => text.replaceAll('|', '\\|');
  const out = [`## PatchBench gate: ${report.headline}`, '', `Baseline \`${report.baseline}\`, candidate \`${report.candidate}\`.`];
  for (const p of report.pairs) {
    if (report.pairs.length > 1 || p.baseline.modelId !== p.candidate.modelId) out.push('', `### ${cell(subject(p))}${report.pairs.length > 1 ? `: ${p.headline}` : ''}`);
    out.push('', `**${STAMPS[p.verdict]}.** ${p.explanation}`);
    if (p.overall) {
      out.push('', '| | Baseline | Candidate | Change |', '|---|---|---|---|', ...summaryRows(p, report.options.alpha).map((r) => `| ${r.join(' | ')} |`));
      const movers = p.tasks.filter((t) => t.difference !== 0);
      if (movers.length) {
        out.push('', '| Task | Baseline | Candidate | Change | p (exact) | Reading |', '|---|---|---|---|---|---|');
        for (const t of movers) out.push(`| ${cell(t.title)} | ${t.baseline.solved}/${t.baseline.scored} | ${t.candidate.solved}/${t.candidate.scored} | ${points(t.difference)} | ${taskP(t)} | ${MOVES[t.movement]} |`);
      }
      const still = p.tasks.length - movers.length;
      out.push('', `${!still ? 'Every task moved.' : `${movers.length ? `The other ${many(still, 'task')}` : `All ${many(still, 'task')}`} scored the same in both runs.`} Overall test: ${p.overall.fell} down and ${p.overall.rose} up, ${pEquals(p.overall.pLower)} one-sided for a drop.`);
      const broke = p.tasks.filter((t) => t.difference < 0 && t.newFailures.length);
      if (broke.length) out.push('', '<details><summary>Tests that newly fail</summary>', '', ...broke.map((t) => `- ${cell(t.title)}: ${cell(list(t.newFailures.map((f) => f.name), 3))}`), '', '</details>');
    }
    const checks = [...comparability(p), ...p.limits.map((l) => `Limit: ${l}`)];
    out.push('', `<details><summary>${p.excluded.length || p.warnings.length ? `Comparability: ${many(p.excluded.length, 'task')} left out, ${many(p.warnings.length, 'caution')}` : 'Comparability: nothing left out'}</summary>`, '', ...(checks.length ? checks : ['Same tasks, same task versions and same harness settings on both sides.']).map((c) => `- ${cell(c)}`), '', '</details>');
  }
  out.push('', '<details><summary>How this is decided</summary>', '', ...report.method.map((m) => `- ${m}`), '', '</details>', '');
  return out.join('\n');
}

export async function writeCompareDashboard(report: CompareReport, file: string): Promise<string> {
  const template = await fs.readFile(path.join(PROJECT_ROOT, 'assets/compare.html'), 'utf8');
  const font = async (name: string): Promise<string> => `data:font/woff2;base64,${await fs.readFile(path.join(PROJECT_ROOT, `assets/fonts/red-hat-${name}-latin-wght-normal.woff2`), 'base64')}`;
  const [display, text] = await Promise.all([font('display'), font('text')]);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, template.replace('__DISPLAY_FONT__', display).replace('__TEXT_FONT__', text).replace('"__DATA__"', () => embedJson(report)));
  return file;
}
