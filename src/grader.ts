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
 * Grade in a clean directory the model never had access to. Only the model's
 * source files are carried over; tests and package.json always come from the task.
 */
export async function grade(task: Task, produced: Snapshot, trialRoot: string, tmpRoot: string): Promise<TestOutcome[]> {
  const base = await fs.mkdtemp(path.join(trialRoot, 'grade-'));
  const ws = path.join(base, 'ws');
  const tmp = path.join(base, 'tmp');
  const harness = path.join(base, 'harness');
  await Promise.all([ws, tmp, harness].map((dir) => fs.mkdir(dir)));
  const pristine = await snapshot(path.join(task.dir, 'workspace'));
  await materialize(new Map([...produced].filter(([file]) => !isProtected(file))), ws);
  await materialize(new Map([...pristine].filter(([file]) => isProtected(file))), ws);
  await fs.cp(path.join(task.dir, 'hidden'), path.join(ws, 'hidden'), { recursive: true });
  await fs.copyFile(path.join(PROJECT_ROOT, 'assets/reporter.mjs'), path.join(harness, 'reporter.mjs'));

  const suites = [
    { suite: 'visible' as const, file: 'test/visible.test.mjs', expected: task.visibleTests },
    { suite: 'hidden' as const, file: 'hidden/hidden.test.mjs', expected: task.hiddenTests },
  ];
  const run = async (file: string, limitMs: number, only: string[] = []): Promise<CommandResult> => {
    const result = await runSandboxed(
      [nodeExecutable, '--test', '--test-timeout=10000', `--test-reporter=${path.join(harness, 'reporter.mjs')}`, ...only, file],
      { writable: [ws, tmp], readable: [harness], hidden: [tmpRoot, PROJECT_ROOT] },
      limitMs,
    );
    // Errors name files by where this copy happened to be; the path inside the workspace is what a reader needs.
    return { ...result, output: result.output.replaceAll(`${ws}/`, '') };
  };
  const outcomes: TestOutcome[] = [];
  for (const { suite, file, expected } of suites) {
    const result = await run(file, 60_000);
    const first = matchOutcomes(expected, suite, result.output, result.timedOut);
    outcomes.push(...(first.some(isSilenced) ? await gradeAlone(first, async (name) => {
      const alone = await run(file, ALONE_MS, [`--test-name-pattern=^${RegExp.escape(name)}$`]);
      return matchOutcomes([name], suite, alone.output, alone.timedOut)[0]!;
    }) : first));
  }
  return outcomes;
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

/** A test counts as passed only if we expected it by name and saw it pass. Silence is failure. */
export function matchOutcomes(expected: string[], suite: TestOutcome['suite'], output: string, timedOut: boolean): TestOutcome[] {
  const seen = new Map<string, { passed: boolean; error?: string }>();
  let crash = '';
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line) as { name: string; passed: boolean; error?: string; crash?: string };
      if (event.crash) { crash = event.crash; continue; }
      const earlier = seen.get(event.name);
      seen.set(event.name, earlier && !earlier.passed ? earlier : event);
    } catch { /* not one of ours */ }
  }
  return expected.map((name) => {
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
