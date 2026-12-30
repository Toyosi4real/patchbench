import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { grade } from './grader.ts';
import { PROJECT_ROOT } from './tasks.ts';
import type { Task, TestOutcome } from './types.ts';
import { snapshot } from './workspace.ts';

const CACHE = path.join(PROJECT_ROOT, 'node_modules', '.cache', 'patchbench', 'baselines');

/** Everything a grade depends on besides the task. When any of it changes, the saved grades are not used again. */
const GRADING_CODE = ['src/grader.ts', 'src/limit.ts', 'src/sandbox.ts', 'src/workspace.ts', 'assets/reporter.mjs'];

async function cacheFile(task: Task, cache: string): Promise<string> {
  const hash = createHash('sha256').update([task.hash, process.version, process.platform, process.arch].join('\0'));
  for (const file of GRADING_CODE) hash.update(`\0${await fs.readFile(path.join(PROJECT_ROOT, file), 'utf8')}`);
  return path.join(cache, `${task.id}-${hash.digest('hex').slice(0, 16)}.json`);
}

const fits = (task: Task, saved: unknown): saved is TestOutcome[] => {
  const names = [...task.visibleTests, ...task.hiddenTests];
  return Array.isArray(saved) && saved.length === names.length && saved.every((t, i) => t?.name === names[i] && typeof t.passed === 'boolean' && (t.suite === 'visible' || t.suite === 'hidden'));
};

/**
 * How the starting code of a task does on its tests. Some of it loops forever, which takes over a
 * minute to establish, and the answer is the same every time, so it is kept between runs.
 * `fresh` grades again and replaces what was saved.
 */
export async function gradeStart(task: Task, tmpRoot: string, { fresh = false, cache = CACHE, gradeWith = grade } = {}): Promise<TestOutcome[]> {
  const file = await cacheFile(task, cache);
  if (!fresh) {
    try {
      const saved: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
      if (fits(task, saved)) return saved;
    } catch { /* nothing saved, or it was damaged: grade it */ }
  }
  const outcomes = await gradeWith(task, await snapshot(path.join(task.dir, 'workspace')), tmpRoot, tmpRoot);
  try {
    await fs.mkdir(cache, { recursive: true });
    // Two runs may finish the same task at once, so each writes its own file and moves it into place.
    await fs.writeFile(`${file}.${process.pid}`, JSON.stringify(outcomes));
    await fs.rename(`${file}.${process.pid}`, file);
  } catch { /* a cache that cannot be written only costs time */ }
  return outcomes;
}
