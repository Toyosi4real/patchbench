import fs from 'node:fs/promises';
import path from 'node:path';

const IGNORED = new Set(['node_modules', '.git']);

export class PathError extends Error {}

const inside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};

/**
 * Turn a model-supplied path into a real path inside `root`.
 *
 * The file tools run in the harness process, outside the OS sandbox, so a
 * symlink created by a sandboxed command must not lead them out of the
 * workspace. We resolve the deepest existing ancestor and re-check it.
 */
export async function confine(root: string, requested: string): Promise<string> {
  if (requested.includes('\0')) throw new PathError('Path contains a null byte');
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, requested);
  if (!inside(realRoot, target)) throw new PathError(`Path is outside the workspace: ${requested}`);
  let existing = target;
  for (;;) {
    try {
      await fs.lstat(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      existing = path.dirname(existing);
    }
  }
  // A dangling symlink passes lstat but fails realpath, which is what we want.
  const real = await fs.realpath(existing).catch(() => {
    throw new PathError(`Path goes through a broken link: ${requested}`);
  });
  if (!inside(realRoot, real)) throw new PathError(`Path is outside the workspace: ${requested}`);
  return path.join(real, path.relative(existing, target));
}

/** Relative paths of regular files, sorted. Symlinks are never followed. */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (IGNORED.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  await walk(root);
  return out.sort();
}

export type Snapshot = Map<string, string>;

export async function snapshot(root: string): Promise<Snapshot> {
  const result: Snapshot = new Map();
  for (const file of await listFiles(root)) result.set(file, await fs.readFile(path.join(root, file), 'utf8'));
  return result;
}

export async function materialize(files: Snapshot, root: string): Promise<void> {
  for (const [file, content] of files) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

export interface FileChange { file: string; kind: 'added' | 'removed' | 'changed'; before: string; after: string }

export function changes(before: Snapshot, after: Snapshot): FileChange[] {
  const result: FileChange[] = [];
  for (const file of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(file);
    const b = after.get(file);
    if (a === b) continue;
    result.push({ file, kind: a === undefined ? 'added' : b === undefined ? 'removed' : 'changed', before: a ?? '', after: b ?? '' });
  }
  return result;
}
