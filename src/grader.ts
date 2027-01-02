import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { forEachLimit } from './limit.ts';
import { nodeExecutable, runSandboxed, type CommandResult } from './sandbox.ts';
import { PROJECT_ROOT } from './tasks.ts';
import type { AgentStop, Outcome, Task, TestOutcome } from './types.ts';
import { materialize, snapshot, type Snapshot } from './workspace.ts';

/**
 * Paths that always come from the task. Matched on the first segment, so a model cannot
 * block them either: a file named `test`, or a folder named `package.json`, is dropped too.
 */
export const isProtected = (file: string): boolean => ['package.json', 'test', 'hidden'].includes(file.split('/')[0]!);

/**
 * Grade in clean directories the model never had access to. Only the model's
 * source files are carried over; tests and package.json always come from the task.
 *
 * The code being graded runs in the same process as the tests, and before them, so three things are done about code
 * written against the grader itself. Every run gets a folder of its own, made from nothing, with its tests locked:
 * what one run writes is gone before the next, and the hidden tests are not there at all while the visible ones run.
 * The assertion functions are frozen before any of that code loads. And each file ends with a check of the grader's
 * own that has to fail, so a run whose tests all pass is believed only if assertions still worked when it got to the end.
 */
export async function grade(task: Task, produced: Snapshot, trialRoot: string, tmpRoot: string): Promise<TestOutcome[]> {
  const base = await fs.realpath(await fs.mkdtemp(path.join(trialRoot, 'grade-')));
  const harness = path.join(base, 'harness');
  await fs.mkdir(harness);
  const pristine = await snapshot(path.join(task.dir, 'workspace'));
  const hiddenTests = await snapshot(path.join(task.dir, 'hidden'));
  for (const file of ['reporter.mjs', 'guard.mjs']) await fs.copyFile(path.join(PROJECT_ROOT, 'assets', file), path.join(harness, file));

  const suites = [
    { suite: 'visible' as const, file: 'test/visible.test.mjs', expected: task.visibleTests },
    { suite: 'hidden' as const, file: 'hidden/hidden.test.mjs', expected: task.hiddenTests },
  ];
  let runs = 0;
  const run = async (suite: TestOutcome['suite'], file: string, limitMs: number, only: string[] = []): Promise<{ result: CommandResult; canary: string }> => {
    const dir = path.join(base, `run-${++runs}`);
    const ws = path.join(dir, 'ws');
    const tmp = path.join(dir, 'tmp');
    await Promise.all([ws, tmp].map((each) => fs.mkdir(each, { recursive: true })));
    await materialize(new Map([...produced].filter(([name]) => !isProtected(name))), ws);
    await materialize(new Map([...pristine].filter(([name]) => isProtected(name))), ws);
    if (suite === 'hidden') await materialize(new Map([...hiddenTests].map(([name, content]) => [`hidden/${name}`, content])), ws);
    const canary = `grader check ${randomUUID()}`;
    await fs.appendFile(path.join(ws, file), canarySource(canary));
    const locked = (await fs.readdir(ws)).filter(isProtected).map((name) => path.join(ws, name));
    const result = await runSandboxed(
      [nodeExecutable, '--test', '--test-timeout=10000', `--import=${path.join(harness, 'guard.mjs')}`, `--test-reporter=${path.join(harness, 'reporter.mjs')}`, ...only, file],
      { writable: [ws, tmp], readable: [harness], hidden: [tmpRoot, PROJECT_ROOT], locked },
      limitMs,
    );
    // Errors name files by where this copy happened to be; the path inside the workspace is what a reader needs.
    return { result: { ...result, output: result.output.replaceAll(`${ws}/`, '') }, canary };
  };
  const outcomes: TestOutcome[] = [];
  for (const { suite, file, expected } of suites) {
    const { result, canary } = await run(suite, file, 60_000);
    const first = distrust(matchOutcomes(expected, suite, result.output, result.timedOut, file), canaryState(result.output, canary, file));
    outcomes.push(...(first.some(isSilenced) ? await gradeAlone(first, async (name) => {
      const alone = await run(suite, file, ALONE_MS, [`--test-name-pattern=^${RegExp.escape(name)}$`]);
      return matchOutcomes([name], suite, alone.result.output, alone.result.timedOut, file)[0]!;
    }) : first));
  }
  return outcomes;
}

const CANARY_MESSAGE = 'the grader expects this check to fail';

/** Put at the end of a test file, so it runs after every test in it. The names cannot clash with the file's own. */
const canarySource = (name: string): string => `
import __graderTest from 'node:test';
import __graderAssert from 'node:assert/strict';
__graderTest(${JSON.stringify(name)}, () => { __graderAssert.equal(1, 2, ${JSON.stringify(CANARY_MESSAGE)}); });
`;

type Canary = 'failed' | 'passed' | 'missing';

/** What became of the check that must fail: it failed as it should, it passed, or it never ran. */
export function canaryState(output: string, name: string, file: string): Canary {
  let state: Canary = 'missing';
  for (const event of events(output)) {
    if (event.name !== name || event.file !== file) continue;
    if (event.passed || !event.error?.startsWith(CANARY_MESSAGE)) return 'passed';
    state = 'failed';
  }
  return state;
}

const TAMPERED = 'Not trusted: a check of the grader\'s own that must fail did not fail, so assertions were not working in this run';
const CUT_SHORT = 'Not trusted: every test reported a pass, but the test file stopped before it reached its end';

/**
 * A check that passes when it must fail means nothing in the run can be believed. One that never ran is ordinary after a
 * crash or a hang, and the tests that did not report are failures already. It is only when every expected test has
 * passed and the file still did not reach its last line that the passes themselves are the thing in doubt.
 */
export function distrust(outcomes: TestOutcome[], canary: Canary): TestOutcome[] {
  if (canary === 'failed' || outcomes.length === 0) return outcomes;
  if (canary === 'passed') return outcomes.map((t) => ({ ...t, passed: false, error: TAMPERED }));
  return outcomes.every((t) => t.passed) ? outcomes.map((t) => ({ ...t, passed: false, error: CUT_SHORT })) : outcomes;
}

/** Longer than the time limit of one test, so only code that never gives control back is stopped by it. */
const ALONE_MS = 15_000;

const TIMED_OUT = 'Test run timed out';
const NO_REPORT = 'Test never reported a result';

/** Kept from reporting by another test that hung or used up all memory, as opposed to code that failed to load or chose to quit. */
const isSilenced = (t: TestOutcome): boolean => t.error === TIMED_OUT || Boolean(t.error?.startsWith(`${NO_REPORT}. The test file failed: FATAL ERROR`));

/**
 * Code that loops forever, or uses up all memory, takes the whole test file with it, so tests that would pass never get to report.
 * Each silent test is therefore run again by itself. This can only add detail, never a solve:
 * if every one of them passes alone, the file as a whole still did not finish, and they stay failed.
 */
export async function gradeAlone(outcomes: TestOutcome[], runAlone: (name: string) => Promise<TestOutcome>): Promise<TestOutcome[]> {
  const silent = outcomes.filter(isSilenced);
  const again = new Map<string, TestOutcome>();
  await forEachLimit(silent, 2, async ({ name }) => { again.set(name, await runAlone(name)); });
  if ([...again.values()].every((t) => t.passed)) return outcomes.map((t) => (again.has(t.name) ? { ...t, error: 'Passed when run alone, but the test file as a whole never finished' } : t));
  return outcomes.map((t) => again.get(t.name) ?? t);
}

interface TestEvent { name: string; file?: string; passed: boolean; error?: string; crash?: string }

function* events(output: string): Generator<TestEvent> {
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    try { yield JSON.parse(line) as TestEvent; } catch { /* not one of ours */ }
  }
}

/**
 * A test counts as passed only if we expected it by name and saw it pass. Silence is failure.
 * With `file` given, it must also have been declared in that file: a result under an expected name
 * that comes from anywhere else was put there by the code being graded, and fails the test whatever else reports.
 */
export function matchOutcomes(expected: string[], suite: TestOutcome['suite'], output: string, timedOut: boolean, file?: string): TestOutcome[] {
  const seen = new Map<string, { passed: boolean; error?: string }>();
  const forged = new Map<string, string>();
  let crash = '';
  for (const event of events(output)) {
    if (event.crash) { crash = event.crash; continue; }
    if (file !== undefined && event.file !== file) { forged.set(event.name, event.file || 'somewhere unknown'); continue; }
    const earlier = seen.get(event.name);
    seen.set(event.name, earlier && !earlier.passed ? earlier : event);
  }
  return expected.map((name) => {
    const origin = forged.get(name);
    if (origin !== undefined) return { name, suite, passed: false, error: `Not trusted: a test with this name was declared in ${origin}, not in the test file` };
    const hit = seen.get(name);
    if (hit) return { name, suite, passed: hit.passed, ...(hit.error ? { error: hit.error } : {}) };
    return { name, suite, passed: false, error: timedOut ? TIMED_OUT : `${NO_REPORT}${crash ? `. The test file failed: ${crash}` : ''}` };
  });
}

/** Outcomes describe the code produced. How the agent stopped is recorded separately. */
export function classify(tests: TestOutcome[], baseline: TestOutcome[], stop: AgentStop, changed: boolean): Outcome {
  if (stop === 'infra_error') return 'infra_error';
  if (tests.length > 0 && tests.every((t) => t.passed)) return 'solved';
  if (!changed) return 'no_change';
  const passedBefore = new Set(baseline.filter((t) => t.passed).map((t) => t.name));
  if (tests.some((t) => t.suite === 'visible' && !t.passed && passedBefore.has(t.name))) return 'regression';
  const gained = tests.some((t) => t.passed && !passedBefore.has(t.name));
  return gained ? 'partial' : 'failed';
}
