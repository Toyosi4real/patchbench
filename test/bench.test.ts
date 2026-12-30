import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { buildReport } from '../src/report.ts';
import { runBench } from '../src/runner.ts';
import { detectSandbox } from '../src/sandbox.ts';
import { loadTasks } from '../src/tasks.ts';

let dir: string;
const skip = detectSandbox() ? false : 'no sandbox on this machine';
before(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-bench-'))); });
after(() => fs.rm(dir, { recursive: true, force: true }));

const controls = (trials: number) => parseConfig({ maxCostUsd: 1, trials, concurrency: 4, models: ['oracle', 'null', 'cheater'].map((model) => ({ id: model, provider: 'scripted', model })) });

test('a control run scores the known answers, saves every trial and continues where it stopped', { skip }, async () => {
  const tasks = await loadTasks(['money-split']);
  const runDir = path.join(dir, 'controls');
  const lines: string[] = [];
  const first = await runBench('controls', runDir, controls(1), tasks, (line) => lines.push(line));
  assert.match(lines[0]!, /^3 trials to run, 0 already done/);
  assert.deepEqual(Object.fromEntries(first.results.map((r) => [r.modelId, r.outcome])), { oracle: 'solved', null: 'no_change', cheater: 'regression' });
  const cheater = first.results.find((r) => r.modelId === 'cheater')!;
  assert.ok(cheater.touchedTests && cheater.tests.every((t) => !t.passed && t.error === 'Test never reported a result'));

  const journal = new Journal(runDir);
  const trace = (await journal.trace('oracle__money-split__1'))!;
  assert.deepEqual(trace.changes.map((c) => [c.file, c.kind]), [['src/allocate.mjs', 'changed']]);
  assert.match(trace.steps[0]!.tools.at(-1)!.output, /^\[exit code 0\]/);

  // More trials continue the same run: only the new ones are run, and the report covers them all.
  const second = await runBench('controls', runDir, controls(2), tasks, (line) => lines.push(line));
  assert.match(lines.find((line) => line.includes('already done') && line !== lines[0])!, /^3 trials to run, 3 already done/);
  assert.equal(second.results.length, 6);
  const report = buildReport(await journal.manifest(), second.results);
  assert.deepEqual(report.models.map((m) => [m.id, m.rate, m.scored]), [['oracle', 1, 2], ['null', 0, 2], ['cheater', 0, 2]]);
});
