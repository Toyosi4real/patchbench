import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { compareRuns, exitCode, loadSide, markdownCompare, pairModels, textCompare, writeCompareDashboard, type Side } from '../src/compare.ts';
import { parseConfig } from '../src/config.ts';
import type { Manifest } from '../src/journal.ts';
import { fisherExact } from '../src/stats.ts';
import { PROJECT_ROOT } from '../src/tasks.ts';
import { zeroUsage, type BenchConfig, type TrialResult } from '../src/types.ts';
import { openPage } from './page.ts';

let dir: string;
before(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-compare-'))); });
after(() => fs.rm(dir, { recursive: true, force: true }));

const near = (actual: number, expected: number, tolerance = 1e-9): void => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} is not ${expected}`);

const config = (over: Partial<BenchConfig> = {}, id = 'm'): BenchConfig => ({ ...parseConfig({ maxCostUsd: 1, models: [{ id, provider: 'anthropic', model: 'model-1', pricing: { input: 1, output: 1 } }] }), ...over });
/** A run where each task is given as [solved, trials], or [solved, trials, version]. */
function run(label: string, tasks: Record<string, [number, number, string?]>, over: { config?: BenchConfig; model?: string; bare?: boolean; extra?: TrialResult[] } = {}): Side {
  const model = over.model ?? 'm';
  const results = Object.entries(tasks).flatMap(([taskId, [solved, trials]]) => Array.from({ length: trials }, (_, i): TrialResult => ({
    key: `${model}__${taskId}__${i + 1}`, modelId: model, taskId, trial: i + 1, outcome: i < solved ? 'solved' : 'partial', stop: 'finished',
    tests: [{ name: 'visible', suite: 'visible', passed: true }, { name: 'edge case', suite: 'hidden', passed: i < solved }], touchedTests: false,
    usage: zeroUsage(), costUsd: 0.5, durationMs: 2000, stepCount: 1, servedModels: [],
  })));
  const manifest: Manifest = {
    version: 1, runId: label, createdAt: '2026-01-01T00:00:00.000Z', node: 'v26.0.0', platform: 'darwin', config: over.config ?? config({}, model),
    tasks: Object.entries(tasks).map(([id, [, , hash]]) => ({ id, title: `Task ${id}`, category: 'c', difficulty: 'hard', hash: hash ?? `hash-${id}` })),
  };
  return { label, sources: [{ label, path: path.join('/runs', label), manifest: over.bare ? null : manifest, results: [...results, ...(over.extra ?? [])] }] };
}
const each = (count: number, cell: [number, number, string?]): Record<string, [number, number, string?]> => Object.fromEntries(Array.from({ length: count }, (_, i) => [`t${i + 1}`, cell]));

test('a consistent drop across enough tasks fails the gate', () => {
  const report = compareRuns(run('before', each(6, [3, 3])), run('after', each(6, [0, 3])));
  const [pair] = report.pairs;
  assert.equal(pair!.verdict, 'regression');
  assert.equal(pair!.overall!.pLower, 1 / 64);
  assert.equal(pair!.overall!.difference, -1);
  assert.equal(exitCode(report), 1);
  // No single task is called: 3 of 3 against 0 of 3 is p = 0.05 before correcting for six tasks.
  assert.ok(pair!.tasks.every((t) => t.movement === 'lower' && t.pLower === fisherExact(3, 3, 0, 3).lower && t.pLowerAdjusted > 0.05));
  assert.deepEqual(pair!.tasks[0]!.newFailures, [{ name: 'edge case', trials: 3 }]);
  assert.match(report.headline, /^Regression: the solve rate fell from 100% to 0%/);
  // The same drop is tolerated when the allowance is set above it.
  assert.equal(compareRuns(run('before', each(6, [3, 3])), run('after', each(6, [2, 3])), { maxDrop: 40 }).verdict, 'inconclusive');
  assert.equal(compareRuns(run('before', each(6, [3, 3])), run('after', each(6, [2, 3])), { maxDrop: 30 }).verdict, 'regression');
});

test('too few tasks or trials is reported as not enough evidence, never as a regression or an all-clear', () => {
  // Every task collapsed, but three tasks can never give p below 1/8.
  const few = compareRuns(run('before', each(3, [3, 3])), run('after', each(3, [0, 3])));
  assert.equal(few.verdict, 'inconclusive');
  assert.equal(few.pairs[0]!.overall!.pLower, 1 / 8);
  assert.match(few.pairs[0]!.limits.join(' '), /With 3 shared tasks, the overall test cannot reach p < 0\.05/);
  assert.match(few.pairs[0]!.limits.join(' '), /no single task can be called on its own/);
  assert.deepEqual([exitCode(few), exitCode(few, true)], [0, 3]);

  // Identical perfect scores are not an all-clear at 36 trials: a true rate of 89% would still produce them.
  const level = compareRuns(run('before', each(12, [3, 3])), run('after', each(12, [3, 3])));
  assert.equal(level.verdict, 'inconclusive');
  near(level.pairs[0]!.overall!.interval.low, 0.0125 ** (1 / 36) - 1, 1e-9);
  assert.match(level.headline, /Not enough evidence to rule out a regression/);
  // With 180 trials a side the same scores do rule out a 10 point drop.
  const plenty = compareRuns(run('before', each(12, [15, 15])), run('after', each(12, [15, 15])));
  assert.equal(plenty.verdict, 'holds');
  assert.equal(exitCode(plenty, true), 0);
  // The bound is 2.4 points, so a drop of 2.2 is not ruled out: what is claimed is rounded up, never down.
  near(plenty.pairs[0]!.overall!.interval.low, -0.0241, 1e-4);
  assert.match(plenty.pairs[0]!.explanation, /A drop of more than 3 points is ruled out/);
  assert.equal(compareRuns(run('before', each(12, [15, 15])), run('after', each(12, [15, 15])), { clearWithin: 1 }).verdict, 'inconclusive');
});

test('one task that clearly broke fails the gate even when the average hides it', () => {
  const report = compareRuns(run('before', { ...each(11, [5, 10]), t12: [10, 10] }), run('after', { ...each(11, [6, 10]), t12: [0, 10] }));
  const [pair] = report.pairs;
  assert.ok(pair!.overall!.pLower > 0.05);
  const broken = pair!.tasks.find((t) => t.taskId === 't12')!;
  assert.equal(broken.movement, 'regressed');
  near(broken.pLowerAdjusted, 12 / 184756, 1e-12);
  assert.equal(pair!.tasks[0], broken);
  assert.equal(pair!.verdict, 'regression');
  assert.match(pair!.headline, /Regression: Task t12 got worse/);
  assert.equal(compareRuns(run('before', each(6, [0, 3])), run('after', each(6, [3, 3]))).verdict, 'improved');
});

test('tasks that cannot be paired are left out, with the reason', () => {
  const infra = (taskId: string, trial: number): TrialResult => ({ key: `m__${taskId}__${trial}`, modelId: 'm', taskId, trial, outcome: 'infra_error', stop: 'infra_error', tests: [], touchedTests: false, usage: zeroUsage(), costUsd: null, durationMs: 5, stepCount: 0, servedModels: [] });
  const base = run('before', { same: [3, 3], edited: [3, 3, 'aaaaaaaa1'], gone: [3, 3], down: [3, 3], shaky: [3, 3] });
  const cand = run('after', { same: [3, 3], edited: [0, 3, 'bbbbbbbb2'], added: [0, 3], down: [0, 0], shaky: [2, 2] }, { extra: [infra('down', 1), infra('down', 2), infra('shaky', 3)] });
  const [pair] = compareRuns(base, cand).pairs;
  assert.deepEqual(pair!.tasks.map((t) => t.taskId).sort(), ['same', 'shaky']);
  assert.deepEqual(Object.fromEntries(pair!.excluded.map((e) => [e.taskId, e.reason])), {
    edited: 'the task itself changed between the runs (version aaaaaaaa against bbbbbbbb)',
    gone: 'it is only in the baseline',
    added: 'it is only in the candidate',
    down: 'none of its 2 trials in the candidate could be scored',
  });
  // The edited task fell from 3 of 3 to 0 of 3, and none of that reaches the figures.
  assert.deepEqual([pair!.baseline.solved, pair!.baseline.scored, pair!.candidate.solved, pair!.candidate.scored], [6, 6, 5, 5]);
  assert.equal(pair!.candidate.unscored, 1);
  assert.match(pair!.warnings.join(' '), /number of scored trials differs on shaky \(for example 3 against 2 on shaky\)/);
  assert.match(pair!.notes.join(' '), /1 trial could not be scored/);

  const none = compareRuns(run('before', { a: [3, 3, 'v1'] }), run('after', { a: [3, 3, 'v2'] }));
  assert.deepEqual([none.verdict, none.pairs[0]!.overall, exitCode(none)], ['incomparable', null, 2]);
});

test('a strict p-value is never described as 100% confidence', async () => {
  for (const [alpha, shown] of [[0.05, '95%'], [0.1, '90%'], [0.025, '97.5%'], [0.001, '99.9%'], [0.0001, '99.99%']] as const) {
    const report = compareRuns(run('before', each(6, [3, 3])), run('after', each(6, [2, 3])), { alpha });
    assert.ok(textCompare(report).includes(`(${shown} interval `), shown);
    assert.ok(report.method.some((m) => m.includes(`holds at ${shown} confidence`)), shown);
    const page = openPage(await fs.readFile(await writeCompareDashboard(report, path.join(dir, 'strict.html')), 'utf8'));
    assert.ok(page.byId('size-text').textContent.includes(`rule out at ${shown} confidence`), shown);
  }
});

test('a change smaller than one point is shown as what it is, not as 0 points', async () => {
  const report = compareRuns(run('before', each(1, [300, 300])), run('after', each(1, [299, 300])));
  assert.match(textCompare(report), /^ {2}t1 +300\/300 +299\/300 +-0\.3 /m);
  assert.match(textCompare(report), /Solve rate +100% +99% +-0\.3 points/);
  assert.match(openPage(await fs.readFile(await writeCompareDashboard(report, path.join(dir, 'small.html')), 'utf8')).byId('kpis').textContent, /\u22120\.3Change, in points/);
});

test('a trial that could not run does not hide or change what the scored trials cost', () => {
  const failed = (costUsd: number | null): TrialResult => ({ ...run('x', { t1: [0, 1] }).sources[0]!.results[0]!, key: 'm__t1__9', trial: 9, outcome: 'infra_error', stop: 'infra_error', tests: [], costUsd });
  for (const cost of [null, 4]) {
    const [pair] = compareRuns(run('before', each(2, [2, 2])), run('after', each(2, [1, 2]), { extra: [failed(cost)] })).pairs;
    assert.deepEqual([pair!.baseline.costPerSolve, pair!.candidate.costPerSolve, pair!.candidate.unscored], [0.5, 1, 1]);
    assert.equal(pair!.tasks.find((t) => t.taskId === 't1')!.candidate.costUsd, 1);
  }
});

test('differences in harness settings and unverifiable runs are called out', () => {
  const tasks = each(6, [3, 3]);
  const changed = compareRuns(run('before', tasks), run('after', tasks, { config: config({ maxSteps: 80, trialTimeoutSec: 60, concurrency: 8, trials: 5 }) })).pairs[0]!;
  assert.match(changed.warnings.join('\n'), /Harness setting maxSteps differs: 40 in the baseline, 80 in the candidate\./);
  assert.match(changed.warnings.join('\n'), /Harness setting trialTimeoutSec differs: 900 in the baseline, 60 in the candidate\./);
  assert.match(changed.notes.join('\n'), /Trials ran 2 at a time in the baseline and 8 in the candidate/);
  assert.equal(changed.tasks.length, 6);

  const other = config();
  other.models[0] = { ...other.models[0]!, provider: 'claude-code', model: 'model-2', effort: 'high' };
  const swapped = compareRuns(run('before', tasks), run('after', tasks, { config: other })).pairs[0]!;
  assert.match(swapped.warnings.join('\n'), /The setups differ \(anthropic against claude-code\)/);
  assert.match(swapped.notes.join('\n'), /Under test: model model-1 in the baseline, model-2 in the candidate\./);
  assert.match(swapped.notes.join('\n'), /Under test: effort default in the baseline, high in the candidate\./);

  const bare = compareRuns(run('before', tasks), run('after', tasks, { bare: true })).pairs[0]!;
  assert.match(bare.warnings.join('\n'), /could not be checked for the candidate: after is a bare results file with no manifest/);
  const clean = compareRuns(run('before', tasks), run('after', tasks)).pairs[0]!;
  assert.deepEqual([clean.warnings, clean.notes, clean.excluded], [[], [], []]);
});

test('models are paired by name, or by the names given', () => {
  const two = (label: string): Side => ({ label, sources: [...run(label, { a: [1, 1] }, { model: 'fast' }).sources, ...run(`${label}-2`, { b: [1, 1] }, { model: 'slow-v2' }).sources] });
  assert.deepEqual(pairModels(two('x'), two('y'), {}), [['fast', 'fast'], ['slow-v2', 'slow-v2']]);
  assert.deepEqual(pairModels(run('x', { a: [1, 1] }, { model: 'old' }), run('y', { a: [1, 1] }, { model: 'new' }), {}), [['old', 'new']]);
  assert.deepEqual(pairModels(two('x'), two('x'), { baselineModel: 'slow', candidateModel: 'fast' }), [['slow-v2', 'fast']]);
  assert.deepEqual(pairModels(two('x'), two('y'), { candidateModel: 'fast' }), [['fast', 'fast']]);
  assert.throws(() => pairModels(two('x'), two('x'), {}), /same run.*--baseline-model and --candidate-model/s);
  assert.throws(() => pairModels(two('x'), two('x'), { baselineModel: 'fast', candidateModel: 'fast' }), /nothing to compare/);
  assert.throws(() => pairModels(two('x'), run('y', { a: [1, 1] }, { model: 'new' }), {}), /share no model name/);
  assert.throws(() => pairModels(two('x'), two('y'), { baselineModel: 'missing' }), /Baseline model "missing" was not found in x\. Models there: fast, slow-v2/);
  assert.throws(() => pairModels(two('x'), two('y'), { baselineModel: 's' }), /matches more than one model/);
  // One task in two sources of one side could mix versions.
  const twice: Side = { label: 'x', sources: [...run('x', { a: [1, 1] }).sources, ...run('x2', { a: [1, 1] }).sources] };
  assert.throws(() => compareRuns(twice, run('y', { a: [1, 1] })), /Task a appears in both x and x2/);
  assert.throws(() => compareRuns(run('x', { a: [1, 1] }), run('y', { a: [1, 1] }), { alpha: 2 }), /--alpha must be between 0 and 1/);
});

test('the stored results give the published figures', async () => {
  const stored = ['claude-code-2026-12-26', 'claude-code-expert-2026-12-26'].map((name) => path.join(PROJECT_ROOT, 'results', `${name}.jsonl`)).join(',');
  const report = compareRuns(await loadSide(stored), await loadSide(stored), { baselineModel: 'sonnet', candidateModel: 'haiku' });
  const [pair] = report.pairs;
  assert.deepEqual([pair!.baseline.solved, pair!.baseline.scored, pair!.candidate.solved, pair!.candidate.scored, pair!.tasks.length], [36, 36, 31, 36, 12]);
  // The README's p = 0.125 is the two-sided value of the same test.
  assert.deepEqual([pair!.overall!.pTwoSided, pair!.overall!.pLower, pair!.overall!.fell, pair!.overall!.rose], [0.125, 0.0625, 4, 0]);
  assert.equal(report.verdict, 'inconclusive');
  assert.equal(pair!.warnings.length, 1);
  assert.deepEqual(pair!.tasks.slice(0, 4).map((t) => [t.taskId, t.candidate.solved]).sort(), [['async-pool', 1], ['cron-timezones', 2], ['csv-stream', 2], ['upgradable-lock', 2]]);
});

test('the summaries say the verdict first and the dashboard is one safe file', async () => {
  const tasks = { ...each(4, [3, 3]), 'odd|name': [3, 3] as [number, number] };
  const base = run('before', tasks);
  base.sources[0]!.manifest!.tasks[0]!.title = '</script><script>alert(1)</script>';
  const report = compareRuns(base, run('after', each(4, [0, 3])));
  const markdown = markdownCompare(report);
  assert.match(markdown, /^## PatchBench gate: Not enough evidence/);
  assert.match(markdown, /\| Solve rate \| 100% \| 0% \| -100 points \(95% interval -100 to -39\) \|/);
  assert.match(markdown, /Left out: odd\\\|name, because it is only in the baseline\./);
  assert.match(markdown, /Fisher's exact test/);
  const text = textCompare(report);
  assert.match(text, /UNSURE {2}Not enough evidence: the 100 point drop could be chance/);
  assert.match(text, /t1 +3\/3 +0\/3 +-100 +0\.050 +lower, not proven/);
  const file = await writeCompareDashboard(report, path.join(dir, 'nested', 'compare.html'));
  const html = await fs.readFile(file, 'utf8');
  assert.ok(!html.includes('__DATA__') && !html.includes('__DISPLAY_FONT__') && !html.includes('__TEXT_FONT__'));
  assert.ok(!html.includes('</script><script>alert(1)'));
  assert.equal(html.match(/<\/script>/g)!.length, 2);
});

test('the compare command reads run folders and exits with the gate result', async () => {
  const save = async (side: Side): Promise<string> => {
    const folder = path.join(dir, side.label);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(side.sources[0]!.manifest));
    await fs.writeFile(path.join(folder, 'results.jsonl'), side.sources[0]!.results.map((r) => `\n${JSON.stringify(r)}\n`).join(''));
    return folder;
  };
  const good = await save(run('good', each(6, [3, 3]))), bad = await save(run('bad', each(6, [0, 3])));
  const cli = async (...args: string[]): Promise<{ code: number; out: string }> => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(PROJECT_ROOT, 'src/cli.ts'), 'compare', ...args, '--html', path.join(dir, 'cli.html')]);
      return { code: 0, out: stdout + stderr };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, out: failed.stdout + failed.stderr };
    }
  };
  const failed = await cli(good, bad, '--json', path.join(dir, 'cli.json'), '--markdown', path.join(dir, 'cli.md'));
  assert.equal(failed.code, 1);
  assert.match(failed.out, /FAIL {2}Regression: the solve rate fell from 100% to 0%/);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'cli.json'), 'utf8')).verdict, 'regression');
  assert.match(await fs.readFile(path.join(dir, 'cli.md'), 'utf8'), /\*\*FAIL\.\*\*/);
  assert.equal((await cli(bad, good)).code, 0);
  // Whatever read the output may be gone. The verdict still stands.
  const unread = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src/cli.ts'), 'compare', bad, good, '--html', path.join(dir, 'unread.html')], { stdio: ['ignore', 'pipe', 'inherit'] });
  unread.stdout.destroy();
  assert.equal(await new Promise((resolve) => unread.on('close', resolve)), 0);
  await fs.access(path.join(dir, 'unread.html'));
  assert.equal((await cli(good, path.join(good, 'results.jsonl'))).code, 2);
  assert.deepEqual([(await cli(good, good)).code, (await cli(good, bad, '--max-drop', '100')).code], [2, 0]);
  const missing = await cli(good, path.join(dir, 'nowhere'));
  assert.equal(missing.code, 2);
  assert.match(missing.out, /No run or results file was found/);
  assert.match((await cli(good, bad, '--alpha', 'lots')).out, /--alpha needs a number, not "lots"/);
  assert.equal((await cli(good)).code, 2);
  // Only a regression may exit with 1, so a mistyped option or a summary that cannot be saved exits with 2.
  const typo = await cli(bad, good, '--max-dorp', '5');
  assert.equal(typo.code, 2);
  assert.match(typo.out, /--max-dorp/);
  await fs.writeFile(path.join(dir, 'a-file'), '');
  assert.equal((await cli(bad, good, '--markdown', path.join(dir, 'a-file', 'gate.md'))).code, 2);
  assert.equal((await cli(bad, good, '--markdown', path.join(dir, 'new-folder', 'gate.md'))).code, 0);
  assert.match(await fs.readFile(path.join(dir, 'new-folder', 'gate.md'), 'utf8'), /PASS/);
});
