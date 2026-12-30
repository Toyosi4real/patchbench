import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task } from './types.ts';
import { snapshot } from './workspace.ts';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TASKS_DIR = path.join(PROJECT_ROOT, 'tasks');

const DIFFICULTIES: Task['difficulty'][] = ['medium', 'hard', 'expert'];

/** Tests are top-level `test('name', ...)` calls, so their names can be read without running them. */
export function testNames(source: string): string[] {
  const names = [...source.matchAll(/^test\('([^'\\]+)'/gm)].map((m) => m[1]!);
  // A test written any other way would run but never be counted, so it is refused instead.
  const unread = (source.match(/^[ \t]*(?:test|it)(?:\.\w+)?\(/gm)?.length ?? 0) - names.length;
  if (unread > 0) throw new Error(`${unread} ${unread === 1 ? 'test' : 'tests'} cannot be read: write each as test('name', ...) at the start of a line, with the name in single quotes`);
  return names;
}

export async function loadTask(dir: string): Promise<Task> {
  const metaFile = path.join(dir, 'task.json');
  let raw: Partial<Record<'title' | 'category' | 'difficulty', unknown>> | null;
  try { raw = JSON.parse(await fs.readFile(metaFile, 'utf8')); } catch (error) {
    throw new Error(`${metaFile} is missing or not valid JSON: ${(error as Error).message}`);
  }
  for (const key of ['title', 'category'] as const) {
    if (typeof raw?.[key] !== 'string' || !raw[key].trim()) throw new Error(`${metaFile}: ${key} must be a non-empty string`);
  }
  if (!DIFFICULTIES.includes(raw!.difficulty as Task['difficulty'])) throw new Error(`${metaFile}: difficulty must be one of ${DIFFICULTIES.join(', ')}`);
  const meta = { title: raw!.title as string, category: raw!.category as string, difficulty: raw!.difficulty as Task['difficulty'] };
  const prompt = (await fs.readFile(path.join(dir, 'prompt.md'), 'utf8').catch(() => '')).trim();
  if (!prompt) throw new Error(`${path.join(dir, 'prompt.md')} is missing or empty: it is the request the model is given`);
  const namesIn = async (file: string): Promise<string[]> => {
    const source = await fs.readFile(path.join(dir, file), 'utf8');
    try { return testNames(source); } catch (error) { throw new Error(`${path.join(dir, file)}: ${(error as Error).message}`); }
  };
  const visibleTests = await namesIn('workspace/test/visible.test.mjs');
  const hiddenTests = await namesIn('hidden/hidden.test.mjs');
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

/** The task folders under `root`, in order. A name in the filter that matches none is an error. */
export async function taskDirs(filter?: string[], root = TASKS_DIR): Promise<string[]> {
  const entries = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const id of filter ?? []) if (!entries.includes(id)) throw new Error(`Unknown task: ${id}. Available tasks: ${entries.join(', ')}`);
  return entries.filter((id) => !filter || filter.includes(id)).map((id) => path.join(root, id));
}

export async function loadTasks(filter?: string[], root = TASKS_DIR): Promise<Task[]> {
  return await Promise.all((await taskDirs(filter, root)).map(loadTask));
}
