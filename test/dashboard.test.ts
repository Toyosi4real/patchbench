import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { compareRuns, loadSide, writeCompareDashboard } from '../src/compare.ts';
import { parseConfig } from '../src/config.ts';
import { Journal, type Manifest } from '../src/journal.ts';
import { buildReport, markdownReport, textReport, writeDashboard } from '../src/report.ts';
import { PROJECT_ROOT } from '../src/tasks.ts';
import { zeroUsage, type Outcome, type TrialResult } from '../src/types.ts';
import type { FileChange } from '../src/workspace.ts';
import { openPage, type Page } from './page.ts';

let dir: string;
before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-pages-')); });
after(() => fs.rm(dir, { recursive: true, force: true }));

const HOSTILE = '</script><script>throw new Error("escaped")</script><img src=x onerror=alert(1)>';
const model = (id: string) => ({ id, provider: 'anthropic', model: id, pricing: { input: 1, output: 1 } });
const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  version: 1, runId: 'nightly', createdAt: '2026-12-26T10:00:00.000Z', node: 'v26.0.0', platform: 'darwin',
  config: parseConfig({ maxCostUsd: 1, trials: 2, models: [model('lab-swift'), model('lab-steady'), { id: 'null', provider: 'scripted', model: 'null' }] }),
  tasks: ['easy-one', 'tricky'].map((id) => ({ id, title: `Task ${id}`, category: 'parsing', difficulty: 'hard' as const, hash: id })), ...over,
});
const trial = (modelId: string, taskId: string, n: number, outcome: Outcome, over: Partial<TrialResult> = {}): TrialResult => ({
  key: `${modelId}__${taskId}__${n}`, modelId, taskId, trial: n, outcome, stop: 'finished', touchedTests: false, usage: zeroUsage(), costUsd: 0.5, durationMs: 2000, stepCount: 1, servedModels: [],
  tests: [{ name: 'works', suite: 'visible', passed: true }, { name: 'edge case', suite: 'hidden', passed: outcome === 'solved', ...(outcome === 'solved' ? {} : { error: HOSTILE }) }], ...over,
});

/** Stores the trials as a run would, then opens the page made from them. */
async function dashboard(name: string, results: TrialResult[], over: Partial<Manifest> = {}): Promise<Page> {
  const journal = new Journal(path.join(dir, name));
  await journal.open(manifest(over));
  const changes: FileChange[] = [{ file: 'src/a.mjs', kind: 'changed', before: 'one\ntwo\nthree', after: `one\n${HOSTILE}\nthree` }];
  for (const result of results) await journal.record({ result, steps: [{ text: HOSTILE, latencyMs: 1, usage: zeroUsage(), tools: [] }], changes });
  return openPage(await fs.readFile(await writeDashboard(journal, buildReport(await journal.manifest(), await journal.results())), 'utf8'));
}
const rows = (page: Page, id: string): string[][] => page.byId(id).all('tr').map((row) => row.children.map((cell) => (typeof cell === 'string' ? cell : cell.textContent)));

test('the dashboard shows the scores, the wall of trials and the comparison, and leaves controls out until asked', async () => {
  const page = await dashboard('full', ['easy-one', 'tricky'].flatMap((task) => [1, 2].flatMap((n) => [
    trial('lab-swift', task, n, task === 'tricky' && n === 2 ? 'partial' : 'solved'), trial('lab-steady', task, n, 'solved'), trial('null', task, n, 'no_change', { costUsd: null }),
  ])));
  assert.equal(page.byId('finding').textContent, 'lab\u2011steady solved every task, every time');
  assert.ok(page.byId('unfinished').hidden);
  assert.equal(page.title, 'PatchBench: nightly');
  assert.match(page.byId('subtitle').textContent, /^nightly, .*2026/);
  // The task that was missed comes first, and the best model is the first column.
  assert.deepEqual(rows(page, 'wall').map((r) => r[0]), ['', 'Task trickyhard', 'Task easy-onehard']);
  const cells = page.byId('wall').all('button');
  assert.deepEqual(cells.map((b) => b.attributes.get('aria-label')), ['lab-steady, Task tricky: 2 of 2 solved', 'lab-swift, Task tricky: 1 of 2 solved', 'lab-steady, Task easy-one: 2 of 2 solved', 'lab-swift, Task easy-one: 2 of 2 solved']);
  assert.deepEqual(cells[1]!.all('i').map((mark) => mark.className), ['trial ', 'trial miss']);
  assert.match(page.byId('pairs').textContent, /Not proven: a 25 point gap could be chance.*lab\u2011swift against lab\u2011steady, over 2 shared tasks, p = 1\.000/);
  assert.equal(page.byId('cost-title').textContent, 'What does one solve cost?');
  assert.deepEqual(rows(page, 'summary').slice(1).map((r) => [r[0], r[2], r[5]]), [['lab-steady', '2 of 2', '$0.50'], ['lab-swift', '1 of 2', '$0.67']]);

  assert.ok(!page.byId('controls-row').hidden);
  page.byId('controls').checked = true;
  page.byId('controls').fire('change');
  assert.deepEqual(rows(page, 'summary').slice(1).map((r) => r[0]), ['lab-steady', 'lab-swift', 'null']);
});

test('selecting a result opens its trials at the first miss, with model output shown only as text', async () => {
  const page = await dashboard('detail', [trial('lab-swift', 'tricky', 1, 'solved'), trial('lab-swift', 'tricky', 2, 'failed', { touchedTests: true })]);
  page.byId('wall').all('button').find((b) => b.attributes.get('aria-label')!.includes('tricky'))!.fire('click');
  assert.ok(page.byId('detail').shown);
  assert.equal(page.byId('detail-title').textContent, 'Task tricky');
  const [first, second] = page.byId('trials').children as { open: boolean; textContent: string; all: (tag: string) => { className: string; textContent: string }[] }[];
  assert.deepEqual([first!.open, second!.open], [false, true]);
  assert.match(second!.textContent, /No progress1 of 2 tests passed, finished by itself, 2\.0s, \$0\.50/);
  assert.match(second!.textContent, /changed the test files\. Those changes were discarded/);
  // The failed test comes first, and the change is shown line by line.
  assert.match(second!.all('li')[0]!.textContent, /^Failed edge case \(hidden\)/);
  assert.deepEqual(second!.all('div').filter((d) => /^ln /.test(d.className)).map((d) => [d.className, d.textContent]), [['ln same', '1 one'], ['ln del', '2−two'], ['ln add', `2+${HOSTILE}`], ['ln same', '3 three']]);
  page.byId('close').fire('click');
  assert.ok(!page.byId('detail').shown);
});

test('a run that was cut short says so, and is not credited with tasks nobody tried', async () => {
  const page = await dashboard('cut-short', [trial('lab-swift', 'tricky', 1, 'solved'), trial('lab-steady', 'tricky', 1, 'infra_error', { stop: 'infra_error', tests: [] })]);
  assert.equal(page.byId('unfinished').textContent, 'This run is not finished: 1 of 12 planned trials have a score, with 10 not run yet and 1 that could not be scored. Run the same command again to complete it.');
  assert.ok(!page.byId('unfinished').hidden);
  assert.doesNotMatch(page.byId('finding').textContent, /every task/);
  assert.match(page.byId('explain').textContent, /^Nothing was missed in the trials scored so far/);
  const half = await dashboard('half', ['easy-one', 'tricky'].map((task) => trial('lab-swift', task, 1, 'solved')));
  assert.match(half.byId('finding').textContent, /solved every task, every time, so far$/);
  const journal = new Journal(path.join(dir, 'cut-short'));
  const report = buildReport(await journal.manifest(), await journal.results());
  for (const text of [textReport(report), markdownReport(report)]) assert.match(text, /not finished: 1 of 12 planned/);
});

test('the dashboard does not round one miss in 300 trials up to 100%', async () => {
  const config = parseConfig({ maxCostUsd: 1, trials: 300, models: [model('lab-swift')] });
  const page = await dashboard('near-perfect', Array.from({ length: 300 }, (_, i) => trial('lab-swift', 'tricky', i + 1, i ? 'solved' : 'failed')), { config });
  assert.match(page.byId('kpis').textContent, /^99%/);
  assert.match(page.byId('finding').textContent, /solved 99% of its trials/);
});

test('the dashboard still draws when nothing was scored, and when there are only controls', async () => {
  const outage = await dashboard('outage', [trial('lab-swift', 'tricky', 1, 'infra_error', { stop: 'infra_error', tests: [], costUsd: null, error: 'HTTP 503' })]);
  assert.equal(outage.byId('finding').textContent, 'No trial could be scored');
  // Opened, it shows the provider's error and no empty list of tests.
  outage.byId('wall').all('button')[0]!.fire('click');
  assert.match(outage.byId('trials').textContent, /^Trial 1Could not runNot graded, provider error, .*HTTP 503/);
  assert.ok(!outage.byId('trials').all('h3').some((h) => h.textContent === 'Tests'));
  assert.match(outage.byId('legend').textContent, /^Not scored$/);
  const config = parseConfig({ maxCostUsd: 1, trials: 1, models: [{ id: 'null', provider: 'scripted', model: 'null' }] });
  const controls = await dashboard('controls', [trial('null', 'tricky', 1, 'no_change', { costUsd: null })], { config });
  assert.ok(controls.byId('controls').checked);
  assert.ok(controls.byId('controls-row').hidden);
  const plain = await dashboard('no-controls', [trial('lab-swift', 'tricky', 1, 'solved')], { config: parseConfig({ maxCostUsd: 1, trials: 1, models: [model('lab-swift')] }) });
  assert.ok(plain.byId('controls-row').hidden);
  assert.match(controls.byId('pairs').textContent, /Needs at least two models that are not control subjects/);
});

test('the comparison page draws the published results, one model against the other', async () => {
  const side = await loadSide(['claude-code-2026-12-26', 'claude-code-expert-2026-12-26'].map((name) => path.join(PROJECT_ROOT, 'results', `${name}.jsonl`)).join(','));
  const file = await writeCompareDashboard(compareRuns(side, side, { baselineModel: 'sonnet', candidateModel: 'haiku' }), path.join(dir, 'compare.html'));
  const page = openPage(await fs.readFile(file, 'utf8'));
  assert.equal(page.byId('stamp').textContent, 'Gate undecided');
  assert.match(page.byId('finding').textContent, /the 14 point drop could be chance/);
  assert.deepEqual([rows(page, 'wall').length, rows(page, 'summary').length], [13, 13]);
  assert.match(page.byId('fair').textContent, /^Yes, with 1 caution$/);
  assert.ok(page.byId('tabs').hidden);
});
