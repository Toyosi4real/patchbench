import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gradeStart } from '../src/baseline.ts';
import { parseConfig } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { missingSetup } from '../src/preflight.ts';
import { buildReport, spentLine } from '../src/report.ts';
import { runBench } from '../src/runner.ts';
import { detectSandbox } from '../src/sandbox.ts';
import { loadTasks, TASKS_DIR } from '../src/tasks.ts';
import type { Task, TestOutcome } from '../src/types.ts';
import { validateAll, validateTask } from '../src/validate.ts';
import { oversized } from '../src/workspace.ts';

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

/** A stand-in model server: replies with the given shell commands, one per turn, then stops. */
async function model(commands: string[]): Promise<{ url: string; close: () => void }> {
  let turn = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    const command = commands[turn++];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [command === undefined
      ? { finish_reason: 'stop', message: { content: 'Done.' } }
      : { finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: `c${turn}`, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command }) } }] } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve).unref());
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}
const local = (baseUrl: string) => parseConfig({ maxCostUsd: 1, trials: 1, models: [{ id: 'local', provider: 'openai-compatible', model: 'x', baseUrl, pricing: { input: 0, output: 0 } }] });

test('a workspace filled with huge files is graded and saved without being kept whole', { skip }, async () => {
  const s = await model([`node -e "fs.writeFileSync('src/big.mjs', Buffer.alloc(3e6, 97)); fs.writeFileSync('src/note.mjs', '// small')"`]);
  try {
    const runDir = path.join(dir, 'huge');
    const { results } = await runBench('huge', runDir, local(s.url), await loadTasks(['money-split']), () => {});
    assert.deepEqual(results.map((r) => [r.outcome, r.stop, r.error]), [['failed', 'finished', undefined]]);
    const trace = (await new Journal(runDir).trace(results[0]!.key))!;
    assert.deepEqual(trace.changes.map((c) => [c.file, c.after]), [['src/big.mjs', oversized(3e6)], ['src/note.mjs', '// small']]);
    assert.ok((await fs.stat(path.join(runDir, 'traces', `${results[0]!.key}.json`))).size < 100_000);
  } finally { s.close(); }
});

test('trials that could not run are counted and explained, then retried by the same command', { skip }, async () => {
  let down = true;
  const server = http.createServer((req, res) => {
    req.resume();
    if (down) return void res.writeHead(401).end('no such key');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Done.' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve).unref());
  try {
    const config = local(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const tasks = await loadTasks(['money-split']);
    const lines: string[] = [];
    const first = await runBench('outage', path.join(dir, 'outage'), config, tasks, (line) => lines.push(line));
    assert.deepEqual([first.errors, first.results[0]!.outcome], [1, 'infra_error']);
    assert.match(lines.at(-1)!, /^1 trial could not run and is not scored: HTTP 401: no such key\. Run the same command again to retry\.$/);
    down = false;
    const second = await runBench('outage', path.join(dir, 'outage'), config, tasks, (line) => lines.push(line));
    assert.deepEqual([second.errors, second.results.map((r) => r.outcome)], [0, ['no_change']]);
  } finally { server.close(); }
});

test('Claude Code trials running side by side are given shares of the spending limit', { skip }, async () => {
  const log = path.join(dir, 'budgets.log'), binary = path.join(dir, 'fake-claude');
  await fs.writeFile(binary, `#!/bin/sh\ncat > /dev/null\necho "$*" >> ${JSON.stringify(log)}\nsleep 0.4\necho '{"is_error":false,"result":"done","num_turns":1,"total_cost_usd":0.25}'\n`, { mode: 0o755 });
  const config = parseConfig({ maxCostUsd: 3, trials: 3, concurrency: 3, models: [{ id: 'cc', provider: 'claude-code', model: 'x', binary }] });
  const { spent, results } = await runBench('shares', path.join(dir, 'shares'), config, await loadTasks(['money-split']), () => {});
  assert.deepEqual([results.length, spent], [3, 0.75]);
  const budgets = (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => Number(/--max-budget-usd (\S+)/.exec(line)![1]));
  assert.deepEqual(budgets, [1, 1, 1]);
});

test('a total that lacks the cost of a stopped agent is shown as a minimum', { skip }, async () => {
  const binary = path.join(dir, 'slow-claude');
  await fs.writeFile(binary, `#!/bin/sh\ncat > /dev/null\n[ "$5" = slow ] && sleep 30\necho '{"is_error":false,"result":"done","num_turns":1,"total_cost_usd":0.25}'\n`, { mode: 0o755 });
  const config = parseConfig({ maxCostUsd: 3, trials: 1, trialTimeoutSec: 3, models: [...['slow', 'quick'].map((model) => ({ id: model, provider: 'claude-code', model, binary })), { id: 'null', provider: 'scripted', model: 'null' }] });
  const { spent, unpriced, results } = await runBench('minimum', path.join(dir, 'minimum'), config, await loadTasks(['money-split']), () => {});
  assert.deepEqual(results.map((r) => [r.modelId, r.stop, r.costUsd]).sort(), [['null', 'finished', null], ['quick', 'finished', 0.25], ['slow', 'timeout', null]]);
  assert.equal(spentLine(spent, unpriced), 'Spent so far: at least $0.25. 1 trial ended without reporting a cost, which the spending limit cannot count.');
  assert.equal(spentLine(0, 0), 'Spent so far: $0');
});

test('continuing a run repeats only the trials that were not scored', { skip }, async () => {
  const [task] = await loadTasks(['money-split']);
  // Both stop at the spending limit: one after writing the solution, one before changing anything.
  const fake = async (name: string, work: string): Promise<string> => {
    const binary = path.join(dir, name);
    await fs.writeFile(binary, `#!/bin/sh\ncat > /dev/null\n${work}\necho '{"is_error":true,"subtype":"error_max_budget_usd","total_cost_usd":0.01}'\n`, { mode: 0o755 });
    return binary;
  };
  const config = parseConfig({ maxCostUsd: 1, trials: 1, concurrency: 1, models: [
    { id: 'solved-in-time', provider: 'claude-code', model: 'x', binary: await fake('in-time', `cp ${JSON.stringify(path.join(task!.dir, 'solution/src/allocate.mjs'))} src/allocate.mjs`) },
    { id: 'cut-short', provider: 'claude-code', model: 'x', binary: await fake('cut-short', ':') },
  ] });
  const runDir = path.join(dir, 'budget-stops');
  const first = await runBench('budget-stops', runDir, config, [task!], () => {});
  assert.deepEqual(first.results.map((r) => [r.modelId, r.outcome, r.stop]).sort(), [['cut-short', 'no_change', 'budget'], ['solved-in-time', 'solved', 'budget']]);
  const lines: string[] = [];
  await runBench('budget-stops', runDir, config, [task!], (line) => lines.push(line));
  assert.match(lines[0]!, /^1 trial to run, 1 already done/);
  assert.match(lines[1]!, /cut-short/);
});

/** A folder of tasks made from copies of a real one, each altered by `change`. */
async function taskSet(name: string, changes: Record<string, (task: string) => Promise<void>>): Promise<string> {
  const root = path.join(dir, name);
  for (const [id, change] of Object.entries(changes)) {
    await fs.cp(path.join(TASKS_DIR, 'money-split'), path.join(root, id), { recursive: true });
    await change(path.join(root, id));
  }
  return root;
}

test('validate reports every task in order, including one that cannot be loaded', { skip }, async () => {
  const root = await taskSet('tasks-mixed', {
    'a-unreadable': (task) => fs.writeFile(path.join(task, 'task.json'), '{ "title": '),
    'b-fair': async () => {},
    'c-unsolved': (task) => fs.copyFile(path.join(task, 'workspace/src/allocate.mjs'), path.join(task, 'solution/src/allocate.mjs')),
  });
  const lines: string[] = [];
  assert.equal(await validateAll(undefined, root, (line) => lines.push(line)), 2);
  assert.match(lines[0]!, /^BAD {2}a-unreadable$/);
  assert.match(lines[1]!, /task\.json is missing or not valid JSON/);
  assert.equal(lines[2], 'ok   b-fair (2 visible, 7 hidden tests)');
  assert.match(lines[3]!, /^BAD {2}c-unsolved \(2 visible, 7 hidden tests\)$/);
  assert.match(lines.slice(4).join('\n'), /solution fails "/);
  assert.equal(lines.at(-1), '\n2 of 3 tasks have problems.');

  lines.length = 0;
  assert.equal(await validateAll(['b-fair'], root, (line) => lines.push(line)), 0);
  assert.match(lines.at(-1)!, /The task is fair/);
  await assert.rejects(validateAll(['nope'], root, () => {}), /Unknown task: nope\. Available tasks: a-unreadable, b-fair, c-unsolved/);
});

test('validate catches a solution folder the grader would not use as written', { skip }, async () => {
  const root = await taskSet('tasks-solutions', {
    'extra-copy': (task) => fs.copyFile(path.join(task, 'workspace/package.json'), path.join(task, 'solution/package.json')),
    'fixed-tests': async (task) => { await fs.mkdir(path.join(task, 'solution/test')); await fs.writeFile(path.join(task, 'solution/test/visible.test.mjs'), ''); },
    'no-prompt': (task) => fs.writeFile(path.join(task, 'prompt.md'), '  \n'),
    'no-solution': (task) => fs.rm(path.join(task, 'solution/src/allocate.mjs')),
    'unchanged-file': async (task) => { for (const side of ['workspace', 'solution']) await fs.writeFile(path.join(task, side, 'src/notes.mjs'), '// notes\n'); },
  });
  const lines: string[] = [];
  assert.equal(await validateAll(undefined, root, (line) => lines.push(line)), 5);
  const text = lines.join('\n');
  assert.match(text, /BAD {2}extra-copy .*\n +solution\/package\.json is never used/);
  assert.match(text, /BAD {2}fixed-tests .*\n +solution\/test\/visible\.test\.mjs is never used/);
  assert.match(text, /BAD {2}no-prompt\n .*prompt\.md is missing or empty/);
  assert.match(text, /BAD {2}no-solution .*\n +solution\/ holds no files/);
  assert.match(text, /BAD {2}unchanged-file .*\n +solution\/src\/notes\.mjs is the same as the starting code/);
});

test('validate --repeat exposes a test that only sometimes passes', async () => {
  const [task] = await loadTasks(['money-split']);
  let runs = 0;
  // Stands in for the grader: the starting code fails as it should, and one hidden test fails on every second run of the solution.
  const grader = async (_task: unknown, produced: Map<string, string>): Promise<TestOutcome[]> => {
    const solved = produced.get('src/allocate.mjs')!.length !== startLength;
    if (solved) runs++;
    return [
      ...task!.visibleTests.map((name, i): TestOutcome => ({ name, suite: 'visible', passed: solved || i === 0 })),
      ...task!.hiddenTests.map((name, i): TestOutcome => ({ name, suite: 'hidden', passed: solved && !(i === 0 && runs % 2 === 0), error: 'took too long' })),
    ];
  };
  const startLength = (await fs.readFile(path.join(task!.dir, 'workspace/src/allocate.mjs'), 'utf8')).length;
  assert.deepEqual((await validateTask(task!, dir, 1, false, grader)).problems, []);
  runs = 0;
  assert.deepEqual((await validateTask(task!, dir, 5, false, grader)).problems, [`solution fails "${task!.hiddenTests[0]}" in 2 of 5 runs, so the test is unreliable: took too long`]);
});

test('the grade of the starting code is kept until the task changes, and a damaged copy is not trusted', async () => {
  const root = await taskSet('tasks-cached', { sample: async () => {} });
  const cache = path.join(dir, 'cache');
  let graded = 0;
  const gradeWith = async (task: Task): Promise<TestOutcome[]> => {
    graded++;
    return [...task.visibleTests.map((name): TestOutcome => ({ name, suite: 'visible', passed: true })), ...task.hiddenTests.map((name): TestOutcome => ({ name, suite: 'hidden', passed: false, error: 'wrong' }))];
  };
  const start = async (fresh = false) => gradeStart((await loadTasks(undefined, root))[0]!, dir, { fresh, cache, gradeWith });
  const first = await start();
  assert.deepEqual([await start(), graded], [first, 1]);
  await start(true);
  assert.equal(graded, 2);
  const [file] = await fs.readdir(cache);
  for (const damage of ['[{"name"', '[]', '{}']) {
    await fs.writeFile(path.join(cache, file!), damage);
    assert.deepEqual(await start(), first);
  }
  assert.equal(graded, 5);
  await fs.appendFile(path.join(root, 'sample/workspace/src/allocate.mjs'), '// edited\n');
  await start();
  assert.deepEqual([graded, (await fs.readdir(cache)).length], [6, 2]);
});

test('a run with a missing key or CLI stops before any trial, naming everything that is missing', async () => {
  delete process.env.PATCHBENCH_TEST_KEY;
  const config = parseConfig({ maxCostUsd: 1, trials: 1, models: [
    { id: 'fine', provider: 'scripted', model: 'oracle' },
    { id: 'keyless', provider: 'openai-compatible', model: 'x', baseUrl: 'http://127.0.0.1:1', apiKeyEnv: 'PATCHBENCH_TEST_KEY', pricing: { input: 0, output: 0 } },
    { id: 'gone', provider: 'claude-code', model: 'x', binary: '/does/not/exist' },
    { id: 'relative', provider: 'claude-code', model: 'x', binary: './claude' },
    { id: 'unknown', provider: 'claude-code', model: 'x', binary: 'no-such-command' },
  ] });
  const runDir = path.join(dir, 'unready');
  await assert.rejects(runBench('unready', runDir, config, await loadTasks(['money-split']), () => {}), (error: Error) => {
    assert.match(error.message, /^The run cannot start:\n {2}- keyless: .*PATCHBENCH_TEST_KEY.*\n {2}- gone: there is no program at \/does\/not\/exist\n {2}- relative: binary must be a full path.*\n {2}- unknown: the command "no-such-command" was not found/);
    return true;
  });
  assert.deepEqual(await new Journal(runDir).results(), []);
  // The claim on the run is given up, so it can be started once the setup is fixed.
  await assert.rejects(fs.access(path.join(runDir, 'run.lock')));
});

test('the Claude API needs a key or a sign-in before a run starts, and is not contacted to find out', async () => {
  const model = { id: 'claude', provider: 'anthropic', model: 'x', pricing: { input: 1, output: 1 } } as const;
  const kept = { ...process.env };
  for (const name of Object.keys(process.env)) if (name.startsWith('ANTHROPIC_')) delete process.env[name];
  // A home folder with no sign-in in it, and an address where any request would fail.
  Object.assign(process.env, { HOME: dir, XDG_CONFIG_HOME: dir, ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' });
  try {
    assert.match((await missingSetup(model))!, /^claude: no key or sign-in for the Claude API was found\. Set ANTHROPIC_API_KEY, or run: ant auth login$/);
    process.env.ANTHROPIC_API_KEY = 'not-a-real-key';
    assert.equal(await missingSetup(model), null);
  } finally {
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, kept);
  }
});
