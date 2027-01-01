import fs from 'node:fs/promises';
import path from 'node:path';
import type { BenchConfig, Task, TraceStep, TrialResult } from './types.ts';
import type { FileChange } from './workspace.ts';

export interface Manifest {
  version: 1;
  runId: string;
  createdAt: string;
  node: string;
  platform: string;
  config: BenchConfig;
  tasks: Pick<Task, 'id' | 'title' | 'category' | 'difficulty' | 'hash'>[];
}

export interface Trace { result: TrialResult; steps: TraceStep[]; changes: FileChange[] }

/** The same text for the same settings, whatever order their names were written in. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
  (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const modelsOf = (m: Manifest): BenchConfig['models'] => m.config.models.toSorted((a, b) => (a.id < b.id ? -1 : 1));

/** What must match for old and new results to be comparable. */
const fingerprint = (m: Manifest): string => {
  const { concurrency: _c, trials: _t, maxCostUsd: _b, ...settings } = m.config;
  return canonical([m.version, { ...settings, models: modelsOf(m) }, m.tasks.map((t) => [t.id, t.hash])]);
};

/** Names what differs between two manifests, so the reader need not compare them by hand. */
function whatChanged(earlier: Manifest, now: Manifest): string {
  const changed: string[] = [];
  const names = (ids: string[]): string => (ids.length <= 4 ? ids.join(', ') : `${ids.slice(0, 4).join(', ')} and ${ids.length - 4} more`);
  const before = new Map(earlier.tasks.map((t) => [t.id, t.hash])), after = new Map(now.tasks.map((t) => [t.id, t.hash]));
  const added = [...after.keys()].filter((id) => !before.has(id)), removed = [...before.keys()].filter((id) => !after.has(id));
  const edited = [...after].filter(([id, hash]) => before.has(id) && before.get(id) !== hash).map(([id]) => id);
  if (added.length) changed.push(`tasks were added (${names(added)})`);
  if (removed.length) changed.push(`tasks were left out (${names(removed)})`);
  if (edited.length) changed.push(`task files were edited (${names(edited)})`);
  const settings = (['maxSteps', 'trialTimeoutSec', 'commandTimeoutSec'] as const).filter((key) => earlier.config[key] !== now.config[key]);
  for (const key of settings) changed.push(`${key} went from ${earlier.config[key]} to ${now.config[key]}`);
  if (canonical(modelsOf(earlier)) !== canonical(modelsOf(now))) changed.push('the models or their settings changed');
  const text = changed.length ? changed.join('; ') : 'The settings changed';
  return text[0]!.toUpperCase() + text.slice(1);
}

/** Written beside the file and moved into place, so an interruption never leaves half a file under the real name. */
async function writeWhole(file: string, text: string): Promise<void> {
  await fs.writeFile(`${file}.tmp`, text);
  await fs.rename(`${file}.tmp`, file);
}

/** The text of a file, or null when there is none. Any other failure is an error: taken for "nothing there", finished trials would be paid for again. */
async function readIfPresent(file: string): Promise<string | null> {
  return await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${file} exists but cannot be read: ${error.message}`);
  });
}

const parseManifest = (file: string, text: string): Manifest => {
  try { return JSON.parse(text) as Manifest; } catch {
    throw new Error(`${file} is damaged and cannot be read. Restore it, or use a new --run name.`);
  }
};

/**
 * One result per line. A line cut short by a crash is skipped, and so is one that parses
 * but is not a trial: the tail of a cut line can be valid JSON by itself, such as `null` or `3`.
 */
export function parseResults(text: string): TrialResult[] {
  const results: TrialResult[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let value: Partial<TrialResult> | null;
    try { value = JSON.parse(line) as Partial<TrialResult> | null; } catch { continue; }
    if (typeof value?.key === 'string' && typeof value.modelId === 'string' && typeof value.taskId === 'string' && Array.isArray(value.tests)) results.push(value as TrialResult);
  }
  return results;
}

/** The latest attempt for each trial. */
export const latestAttempts = (attempts: TrialResult[]): TrialResult[] => [...new Map(attempts.map((r) => [r.key, r])).values()];

const isRunning = (pid: number): boolean => {
  // Signal 0 only asks whether the process exists. A refusal means it does, under another user.
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

export class MissingRun extends Error {}

/** Append-only results, so a crash loses at most the trial that was in progress. */
export class Journal {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }

  async open(manifest: Manifest): Promise<void> {
    await fs.mkdir(path.join(this.dir, 'traces'), { recursive: true });
    const file = path.join(this.dir, 'manifest.json');
    const existing = await readIfPresent(file);
    const earlier = existing === null ? null : parseManifest(file, existing);
    if (earlier && fingerprint(earlier) !== fingerprint(manifest)) {
      throw new Error(`${whatChanged(earlier, manifest)} since this run started. Use a new --run name so results stay comparable.`);
    }
    // Without the manifest nobody can tell which settings and task versions these results were made with.
    if (!earlier && (await this.attempts()).length) throw new Error(`${this.dir} holds results but no manifest.json, so they cannot be continued. Restore that file, or use a new --run name.`);
    // Continuing a run keeps the date it started, which is the date its report shows.
    await writeWhole(file, JSON.stringify({ ...manifest, createdAt: earlier?.createdAt ?? manifest.createdAt }, null, 2));
  }

  /**
   * Claims the run for this process. Two at once would run, and pay for, the same trials twice.
   * A claim left by a process that no longer exists is taken over. Returns the function that gives it up.
   */
  async lock(): Promise<() => Promise<void>> {
    await fs.mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, 'run.lock');
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.writeFile(file, String(process.pid), { flag: 'wx' });
        return () => fs.rm(file, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const owner = Number(await fs.readFile(file, 'utf8').catch(() => ''));
      if (attempt > 3 || (owner > 0 && isRunning(owner))) {
        throw new Error(`The run "${path.basename(this.dir)}" is already in progress${owner ? ` in process ${owner}` : ''}. Wait for it, or use a new --run name. If nothing is running, delete ${file}.`);
      }
      await fs.rm(file, { force: true });
    }
  }

  async manifest(): Promise<Manifest> {
    const file = path.join(this.dir, 'manifest.json');
    const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new MissingRun(`No run named "${path.basename(this.dir)}" was found. Start it with: run --config <file> --run ${path.basename(this.dir)}`);
      throw error;
    });
    return parseManifest(file, text);
  }

  /** Every attempt ever recorded, including retried infrastructure errors. Used for spend. */
  async attempts(): Promise<TrialResult[]> {
    return parseResults(await readIfPresent(path.join(this.dir, 'results.jsonl')) ?? '');
  }

  /** The latest attempt for each trial. */
  async results(): Promise<TrialResult[]> {
    return latestAttempts(await this.attempts());
  }

  async record(trace: Trace): Promise<void> {
    await writeWhole(path.join(this.dir, 'traces', `${trace.result.key}.json`), JSON.stringify(trace));
    // The leading newline isolates this record from any half-written line before it.
    await fs.appendFile(path.join(this.dir, 'results.jsonl'), `\n${JSON.stringify(trace.result)}\n`);
  }

  async trace(key: string): Promise<Trace | null> {
    const text = await fs.readFile(path.join(this.dir, 'traces', `${key}.json`), 'utf8').catch(() => null);
    // A trace that cannot be read costs the report its detail for one trial, not the whole report.
    try { return text ? JSON.parse(text) as Trace : null; } catch { return null; }
  }
}
