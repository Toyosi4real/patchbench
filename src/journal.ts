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

/** Append-only results, so a crash loses at most the trial that was in progress. */
export class Journal {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }

  async open(manifest: Manifest): Promise<void> {
    await fs.mkdir(path.join(this.dir, 'traces'), { recursive: true });
    const file = path.join(this.dir, 'manifest.json');
    const existing = await fs.readFile(file, 'utf8').catch(() => null);
    if (existing && fingerprint(JSON.parse(existing) as Manifest) !== fingerprint(manifest)) {
      throw new Error('Models, tasks or limits changed since this run started. Use a new --run name so results stay comparable.');
    }
    await fs.writeFile(file, JSON.stringify(manifest, null, 2));
  }

  async manifest(): Promise<Manifest> {
    const text = await fs.readFile(path.join(this.dir, 'manifest.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`No run named "${path.basename(this.dir)}" was found. Start it with: run --config <file> --run ${path.basename(this.dir)}`);
      throw error;
    });
    return JSON.parse(text) as Manifest;
  }

  /** Every attempt ever recorded, including retried infrastructure errors. Used for spend. */
  async attempts(): Promise<TrialResult[]> {
    const text = await fs.readFile(path.join(this.dir, 'results.jsonl'), 'utf8').catch(() => '');
    const results: TrialResult[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { results.push(JSON.parse(line) as TrialResult); } catch { /* a line cut short by a crash */ }
    }
    return results;
  }

  /** The latest attempt for each trial. */
  async results(): Promise<TrialResult[]> {
    return [...new Map((await this.attempts()).map((r) => [r.key, r])).values()];
  }

  async record(trace: Trace): Promise<void> {
    await fs.writeFile(path.join(this.dir, 'traces', `${trace.result.key}.json`), JSON.stringify(trace));
    // The leading newline isolates this record from any half-written line before it.
    await fs.appendFile(path.join(this.dir, 'results.jsonl'), `\n${JSON.stringify(trace.result)}\n`);
  }

  async trace(key: string): Promise<Trace | null> {
    const text = await fs.readFile(path.join(this.dir, 'traces', `${key}.json`), 'utf8').catch(() => null);
    return text ? JSON.parse(text) as Trace : null;
  }
}
