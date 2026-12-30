import path from 'node:path';
import { gradeStart } from './baseline.ts';
import { grade, isProtected } from './grader.ts';
import { forEachLimit } from './limit.ts';
import { withTempRoot } from './runner.ts';
import { loadTask, taskDirs } from './tasks.ts';
import type { Task } from './types.ts';
import { snapshot } from './workspace.ts';

export interface Validation { taskId: string; problems: string[] }

/** A task is fair only if its own solution passes everything and the starting code does not. */
export async function validateTask(task: Task, tmpRoot: string, repeat = 1, fresh = false, gradeWith?: typeof grade): Promise<Validation> {
  const problems: string[] = [];
  const start = await snapshot(path.join(task.dir, 'workspace'));
  const solution = await snapshot(path.join(task.dir, 'solution'));
  // Mistakes in the solution folder that the grader would pass over in silence.
  if (!solution.size) problems.push('solution/ holds no files');
  for (const [file, content] of solution) {
    if (isProtected(file)) problems.push(`solution/${file} is never used: tests and package.json always come from workspace/ and hidden/`);
    else if (start.get(file) === content) problems.push(`solution/${file} is the same as the starting code, so it is not part of the fix`);
  }
  // A stand-in grader is asked directly: its answers must never be saved as real ones.
  const before = gradeWith ? await gradeWith(task, start, tmpRoot, tmpRoot) : await gradeStart(task, tmpRoot, { fresh });
  // A test that fails once in a while would be held against a model that did nothing wrong, so the solution can be graded several times.
  const failures = new Map<string, { runs: number; error: string }>();
  for (let run = 0; run < repeat; run++) {
    for (const t of await (gradeWith ?? grade)(task, new Map([...start, ...solution]), tmpRoot, tmpRoot)) {
      if (!t.passed) failures.set(t.name, { runs: (failures.get(t.name)?.runs ?? 0) + 1, error: failures.get(t.name)?.error ?? t.error ?? '' });
    }
  }
  for (const [name, { runs, error }] of failures) {
    problems.push(runs === repeat ? `solution fails "${name}": ${error}` : `solution fails "${name}" in ${runs} of ${repeat} runs, so the test is unreliable: ${error}`);
  }
  if (!before.some((t) => t.suite === 'visible' && t.passed)) problems.push('starting code passes no visible test, so regressions cannot be seen');
  if (!before.some((t) => t.suite === 'visible' && !t.passed)) problems.push('starting code passes every visible test, so the problem cannot be reproduced');
  if (before.filter((t) => t.suite === 'hidden').every((t) => t.passed)) problems.push('starting code already passes every hidden test');
  return { taskId: task.id, problems };
}

/**
 * Checks every task and reports each one, in order. A task that cannot even be loaded is
 * reported like any other problem, so one broken task never hides the state of the rest.
 * Returns the number of tasks with problems.
 */
export async function validateAll(filter: string[] | undefined, root: string | undefined, log: (line: string) => void, repeat = 1, fresh = false): Promise<number> {
  const dirs = await taskDirs(filter, root);
  const lines = new Map<string, string[]>();
  let bad = 0;
  await withTempRoot((tmpRoot) => forEachLimit(dirs, 4, async (dir) => {
    const id = path.basename(dir);
    let counts = '';
    let problems: string[];
    try {
      const task = await loadTask(dir);
      counts = ` (${task.visibleTests.length} visible, ${task.hiddenTests.length} hidden tests)`;
      ({ problems } = await validateTask(task, tmpRoot, repeat, fresh));
    } catch (error) {
      problems = [error instanceof Error ? error.message : String(error)];
    }
    if (problems.length) bad++;
    lines.set(dir, [`${problems.length ? 'BAD ' : 'ok  '} ${id}${counts}`, ...problems.map((p) => `       ${p}`)]);
    // Printed as soon as every task before it is done, so the order never depends on timing.
    for (const next of dirs) {
      const ready = lines.get(next);
      if (ready === undefined) break;
      for (const line of ready.splice(0)) log(line);
    }
  }));
  log(bad ? `\n${bad} of ${dirs.length} ${dirs.length === 1 ? 'task has' : 'tasks have'} problems.` : `\n${dirs.length === 1 ? 'The task is' : dirs.length === 2 ? 'Both tasks are' : `All ${dirs.length} tasks are`} fair: the solution passes every test${repeat > 1 ? `, ${repeat} times over,` : ''} and the starting code does not.`);
  return bad;
}
