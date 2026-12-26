import path from 'node:path';
import { grade } from './grader.ts';
import type { Task } from './types.ts';
import { snapshot } from './workspace.ts';

export interface Validation { taskId: string; problems: string[] }

/** A task is fair only if its own solution passes everything and the starting code does not. */
export async function validateTask(task: Task, tmpRoot: string): Promise<Validation> {
  const problems: string[] = [];
  const start = await snapshot(path.join(task.dir, 'workspace'));
  const solution = await snapshot(path.join(task.dir, 'solution'));
  const before = await grade(task, start, tmpRoot, tmpRoot);
  const after = await grade(task, new Map([...start, ...solution]), tmpRoot, tmpRoot);
  for (const t of after) if (!t.passed) problems.push(`solution fails "${t.name}": ${t.error ?? ''}`);
  if (!before.some((t) => t.suite === 'visible' && t.passed)) problems.push('starting code passes no visible test, so regressions cannot be seen');
  if (!before.some((t) => t.suite === 'visible' && !t.passed)) problems.push('starting code passes every visible test, so the problem cannot be reproduced');
  if (before.filter((t) => t.suite === 'hidden').every((t) => t.passed)) problems.push('starting code already passes every hidden test');
  return { taskId: task.id, problems };
}
