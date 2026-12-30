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

/** What must match for old and new results to be comparable. */
const fingerprint = (m: Manifest): string => {
  const { concurrency: _c, trials: _t, maxCostUsd: _b, ...settings } = m.config;
  return JSON.stringify([m.version, settings, m.tasks.map((t) => [t.id, t.hash])]);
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
  if (JSON.stringify(earlier.config.models) !== JSON.stringify(now.config.models)) changed.push('the models or their settings changed');
  const text = changed.length ? changed.join('; ') : 'The settings changed';
  return text[0]!.toUpperCase() + text.slice(1);
}

/** Written beside the file and moved into place, so an interruption never leaves half a file under the real name. */
async function writeWhole(file: string, text: string): Promise<void> {
  await fs.writeFile(`${file}.tmp`, text);
  await fs.rename(`${file}.tmp`, file);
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

/** Append-only results, so a crash loses at most the trial that was in progress. */
export class Journal {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }

  async open(manifest: Manifest): Promise<void> {
    await fs.mkdir(path.join(this.dir, 'traces'), { recursive: true });
    const file = path.join(this.dir, 'manifest.json');
    const existing = await fs.readFile(file, 'utf8').catch(() => null);
    const earlier = existing === null ? null : parseManifest(file, existing);
    if (earlier && fingerprint(earlier) !== fingerprint(manifest)) {
      throw new Error(`${whatChanged(earlier, manifest)} since this run started. Use a new --run name so results stay comparable.`);
    }
    // Continuing a run keeps the date it started, which is the date its report shows.
    await writeWhole(file, JSON.stringify({ ...manifest, createdAt: earlier?.createdAt ?? manifest.createdAt }, null, 2));
  }

  async manifest(): Promise<Manifest> {
    const file = path.join(this.dir, 'manifest.json');
    const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`No run named "${path.basename(this.dir)}" was found. Start it with: run --config <file> --run ${path.basename(this.dir)}`);
      throw error;
    });
    return parseManifest(file, text);
  }

  /** Every attempt ever recorded, including retried infrastructure errors. Used for spend. */
  async attempts(): Promise<TrialResult[]> {
    return parseResults(await fs.readFile(path.join(this.dir, 'results.jsonl'), 'utf8').catch(() => ''));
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
