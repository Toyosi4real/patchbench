import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

/** Finder drops .DS_Store into any folder it shows, which would otherwise count as an edit to the task. */
const IGNORED = new Set(['node_modules', '.git', '.DS_Store']);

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
  // Opening a pipe waits for its other end, which may never come, and nothing could interrupt it.
  const stat = await fs.stat(real);
  if (!stat.isFile() && !stat.isDirectory()) throw new PathError(`Not a regular file: ${requested}`);
  return path.join(real, path.relative(existing, target));
}

/** Folders can be nested until the system refuses to open them by path. No source file is anywhere near this deep. */
const MAX_PATH_BYTES = 512;

/** Relative paths of regular files, sorted. Symlinks are never followed, and anything nested absurdly deep is passed over. */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (IGNORED.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (Buffer.byteLength(path.relative(root, full)) > MAX_PATH_BYTES) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  await walk(root);
  return out.sort();
}

/**
 * Give the harness back access to a tree. Model-written code can chmod what it owns,
 * and a file the harness cannot read or delete must not stop the whole run.
 * Links are not followed, and a failure to change one entry is not an error.
 */
export async function unlock(target: string): Promise<void> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat || !(stat.isDirectory() || stat.isFile())) return;
  const needed = stat.isDirectory() ? 0o700 : 0o600;
  if ((stat.mode & needed) !== needed) await fs.chmod(target, stat.mode | needed).catch(() => {});
  if (!stat.isDirectory()) return;
  for (const entry of await fs.readdir(target).catch(() => [])) await unlock(path.join(target, entry));
}

export async function removeTree(dir: string): Promise<void> {
  await unlock(dir);
  await fs.rm(dir, { recursive: true, force: true }).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENAMETOOLONG') throw error;
    // Node deletes by full path, which a deep enough tree makes too long. rm steps into each folder instead.
    await promisify(execFile)('/bin/rm', ['-rf', dir]);
  });
}

export type Snapshot = Map<string, string>;

/** What stands in for a file that was too large to keep. */
export const oversized = (bytes: number): string => `[PatchBench did not keep this file: ${bytes} bytes is over the size limit]\n`;

/**
 * Reads every file under `root`. With a limit, a file larger than `maxFileBytes` is replaced by a
 * short note, and so is every file once `maxTotalBytes` have been read: a workspace a model
 * filled with gigabytes must not exhaust memory or be copied into the trace and the report.
 */
export async function snapshot(root: string, limit?: { maxFileBytes: number; maxTotalBytes: number }): Promise<Snapshot> {
  const result: Snapshot = new Map();
  let total = 0;
  for (const file of await listFiles(root)) {
    const full = path.join(root, file);
    if (limit) {
      const { size } = await fs.stat(full);
      if (size > limit.maxFileBytes || total + size > limit.maxTotalBytes) { result.set(file, oversized(size)); continue; }
      total += size;
    }
    result.set(file, await fs.readFile(full, 'utf8'));
  }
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
