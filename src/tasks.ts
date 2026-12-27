import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task } from './types.ts';
import { snapshot } from './workspace.ts';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TASKS_DIR = path.join(PROJECT_ROOT, 'tasks');

/** Tests are top-level `test('name', ...)` calls, so their names can be read without running them. */
export function testNames(source: string): string[] {
  return [...source.matchAll(/^test\('([^'\\]+)'/gm)].map((m) => m[1]!);
}

export async function loadTask(dir: string): Promise<Task> {
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'task.json'), 'utf8')) as Pick<Task, 'title' | 'category' | 'difficulty'>;
  const prompt = (await fs.readFile(path.join(dir, 'prompt.md'), 'utf8')).trim();
  const visibleTests = testNames(await fs.readFile(path.join(dir, 'workspace/test/visible.test.mjs'), 'utf8'));
  const hiddenTests = testNames(await fs.readFile(path.join(dir, 'hidden/hidden.test.mjs'), 'utf8'));
  const names = [...visibleTests, ...hiddenTests];
  if (!visibleTests.length || !hiddenTests.length) throw new Error(`${dir}: needs visible and hidden tests`);
  if (new Set(names).size !== names.length) throw new Error(`${dir}: test names must be unique`);
  const hash = createHash('sha256');
  for (const [file, content] of await snapshot(dir)) hash.update(`${file}\0${content}\0`);
  return { ...meta, id: path.basename(dir), prompt, dir, visibleTests, hiddenTests, hash: hash.digest('hex').slice(0, 16) };
}

/** Reads a `--tasks a,b` value. Spaces and empty entries are ignored, so "a, b" and "a,b," both work. */
export function parseTaskFilter(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const ids = value.split(',').map((id) => id.trim()).filter(Boolean);
  if (!ids.length) throw new Error('--tasks needs at least one task name');
  return ids;
}

export async function loadTasks(filter?: string[], root = TASKS_DIR): Promise<Task[]> {
  const entries = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const id of filter ?? []) if (!entries.includes(id)) throw new Error(`Unknown task: ${id}. Available tasks: ${entries.join(', ')}`);
  return await Promise.all(entries.filter((id) => !filter || filter.includes(id)).map((id) => loadTask(path.join(root, id))));
}
