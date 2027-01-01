import fs from 'node:fs/promises';
import path from 'node:path';
import type { Journal, Manifest, Trace } from './journal.ts';
import { comparePaired, quantile, wilson, type Interval, type PairedComparison } from './stats.ts';
import { PROJECT_ROOT } from './tasks.ts';
import type { Outcome, TrialResult } from './types.ts';

export interface ModelSummary {
  id: string;
  harness: 'shared tools' | 'claude-code' | 'control';
  scored: number;
  excluded: number;
  solved: number;
  /** Mean of the per-task solve rates, so every task counts equally. */
  rate: number | null;
  interval: Interval | null;
  tasksEver: number;
  tasksAlways: number;
  tasksSeen: number;
  /** Of the scored trials, or null when one of them did not report a cost. */
  costUsd: number | null;
  costPerSolve: number | null;
  medianSeconds: number | null;
  outcomes: Partial<Record<Outcome, number>>;
}

export interface Report {
  manifest: Manifest;
  models: ModelSummary[];
  comparisons: ({ a: string; b: string } & PairedComparison)[];
  results: TrialResult[];
  /** How much of the planned run has a score. Until all of it has, a perfect rate may only mean the rest is missing. */
  progress: { planned: number; scored: number; notRun: number; notScored: number };
}

/** Trials the bench cut short or could not run say nothing about the model. */
export const isScored = (r: TrialResult): boolean => r.outcome !== 'infra_error' && !(r.stop === 'budget' && r.outcome !== 'solved');

export function taskRates(results: TrialResult[], modelId: string): Map<string, number> {
  const groups = new Map<string, TrialResult[]>();
  for (const r of results) if (r.modelId === modelId && isScored(r)) groups.set(r.taskId, [...(groups.get(r.taskId) ?? []), r]);
  return new Map([...groups].map(([task, rs]) => [task, rs.filter((r) => r.outcome === 'solved').length / rs.length]));
}

export function buildReport(manifest: Manifest, results: TrialResult[]): Report {
  const models = manifest.config.models.map((model): ModelSummary => {
    const all = results.filter((r) => r.modelId === model.id);
    const scored = all.filter(isScored);
    const solved = scored.filter((r) => r.outcome === 'solved').length;
    const rates = [...taskRates(results, model.id).values()];
    const rate = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
    // Of the scored trials only. An outage says nothing about what a model costs, and its cost is often unknown, which would hide that of all the others.
    const costUsd = scored.length && scored.every((r) => r.costUsd !== null) ? scored.reduce((s, r) => s + r.costUsd!, 0) : null;
    const outcomes: Partial<Record<Outcome, number>> = {};
    for (const r of all) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    return {
      id: model.id,
      harness: model.provider === 'scripted' ? 'control' : model.provider === 'claude-code' ? 'claude-code' : 'shared tools',
      scored: scored.length, excluded: all.length - scored.length, solved, rate,
      // Conservative on purpose: repeats of a task are correlated, so n is the number of tasks, not trials.
      interval: rate === null ? null : wilson(rate * rates.length, rates.length),
      tasksEver: rates.filter((r) => r > 0).length, tasksAlways: rates.filter((r) => r === 1).length, tasksSeen: rates.length,
      costUsd, costPerSolve: costUsd === null || solved === 0 ? null : costUsd / solved,
      medianSeconds: scored.length ? quantile(scored.map((r) => r.durationMs), 0.5) / 1000 : null,
      outcomes,
    };
  });
  const comparisons = models.flatMap((a, i) => models.slice(i + 1).flatMap((b) => {
    if (a.harness === 'control' || b.harness === 'control') return [];
    const result = comparePaired(taskRates(results, a.id), taskRates(results, b.id));
    return result ? [{ a: a.id, b: b.id, ...result }] : [];
  }));
  const byKey = new Map(results.map((r) => [r.key, r]));
  const { trials } = manifest.config;
  const plan = manifest.config.models.flatMap((m) => manifest.tasks.flatMap((t) => Array.from({ length: trials }, (_, i) => byKey.get(`${m.id}__${t.id}__${i + 1}`))));
  const scored = plan.filter((r) => r && isScored(r)).length, notRun = plan.filter((r) => !r).length;
  return { manifest, models, comparisons, results, progress: { planned: plan.length, scored, notRun, notScored: plan.length - scored - notRun } };
}

const percent = (x: number): string => `${Math.round(x * 100)}%`;
/** A solve rate. 100% is kept for models that solved every trial, and 0% for those that solved none. */
export const ratePercent = (x: number): string => (x > 0 && x < 1 ? `${Math.min(99, Math.max(1, Math.round(x * 100)))}%` : percent(x));
/** The size of a change in points. One under a point keeps a decimal: shown as 0 it would contradict the trials beside it. */
export const pointSize = (x: number): string => {
  const size = Math.abs(x) * 100;
  return size < 1e-9 || size >= 0.95 ? String(Math.round(size)) : Math.max(0.1, size).toFixed(1);
};
/** The same with its direction, such as +14. */
export const points = (x: number): string => `${pointSize(x) === '0' ? '' : x > 0 ? '+' : '-'}${pointSize(x)}`;
export const dollars = (x: number | null): string => (x === null ? 'n/a' : x === 0 ? '$0' : x < 0.01 ? `$${x.toFixed(4)}` : x < 0.1 ? `$${x.toFixed(3)}` : `$${x.toFixed(2)}`);

/** What a run has cost. An agent stopped before it could report its cost may have spent money all the same. */
export const spentLine = (spent: number, unpriced: number): string => (unpriced
  ? `Spent so far: at least ${dollars(spent)}. ${unpriced} ${unpriced === 1 ? 'trial' : 'trials'} ended without reporting a cost, which the spending limit cannot count.`
  : `Spent so far: ${dollars(spent)}`);

/** One sentence for a run that is not finished, or null. */
export function unfinished({ progress: { planned, scored, notRun, notScored } }: Report): string | null {
  if (scored === planned) return null;
  const parts = [notRun ? `${notRun} not run yet` : '', notScored ? `${notScored} that could not be scored` : ''].filter(Boolean);
  return `This run is not finished: ${scored} of ${planned} planned trials have a score, with ${parts.join(' and ')}. Run the same command again to complete it.`;
}

/** A very small p-value is never shown as 0.000, which would claim certainty. */
export const pEquals = (p: number): string => (p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`);

export function textReport(report: Report): string {
  const rows = [['Model', 'Solve rate', '95% interval', 'Every trial', 'Cost', 'Per solve', 'Median time', 'Excluded']];
  for (const m of [...report.models].sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1))) {
    rows.push([
      m.id, m.rate === null ? 'n/a' : ratePercent(m.rate), m.interval ? `${percent(m.interval.low)} to ${percent(m.interval.high)}` : 'n/a',
      `${m.tasksAlways}/${m.tasksSeen} tasks`, dollars(m.costUsd), dollars(m.costPerSolve),
      m.medianSeconds === null ? 'n/a' : `${m.medianSeconds.toFixed(1)}s`, String(m.excluded),
    ]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const lines = rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd());
  for (const c of report.comparisons) {
    lines.push(`${c.a} vs ${c.b}: ${points(c.difference)} points over ${c.tasks} shared tasks, ${pEquals(c.pValue)}${c.pValue < 0.05 ? '' : ' (no clear difference)'}`);
  }
  const missing = unfinished(report);
  if (missing) lines.push('', missing);
  return lines.join('\n');
}

/** The results as a Markdown table, for a README or a pull request. Controls are listed apart, since they test the bench and not a model. */
export function markdownReport(report: Report): string {
  const tasks = report.manifest.tasks.length;
  const row = (m: ModelSummary): string => `| ${[
    m.id, `${m.solved} of ${m.scored}`,
    m.rate === null || !m.interval ? 'n/a' : `${ratePercent(m.rate)} (${percent(m.interval.low)} to ${percent(m.interval.high)})`,
    `${m.tasksAlways} of ${m.tasksSeen} tasks`, dollars(m.costPerSolve), m.medianSeconds === null ? 'n/a' : `${m.medianSeconds.toFixed(1)}s`, String(m.excluded),
  ].join(' | ')} |`;
  const table = (models: ModelSummary[]): string[] => [
    '| Model | Trials solved | Solve rate (95% interval) | Solved every time | Cost per solve | Median time | Not scored |', '|---|---|---|---|---|---|---|',
    ...[...models].sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1)).map(row),
  ];
  const subjects = report.models.filter((m) => m.harness !== 'control'), controls = report.models.filter((m) => m.harness === 'control');
  const out = [`## PatchBench results: ${report.manifest.runId}`, '', `${report.manifest.createdAt.slice(0, 10)}, ${tasks} ${tasks === 1 ? 'task' : 'tasks'}, ${report.manifest.config.trials} ${report.manifest.config.trials === 1 ? 'try' : 'tries'} each. The interval counts tasks, not trials.`];
  const missing = unfinished(report);
  if (missing) out.push('', `**${missing}**`);
  if (subjects.length) out.push('', ...table(subjects));
  for (const c of report.comparisons) {
    out.push('', `- \`${c.a}\` against \`${c.b}\`: ${points(c.difference)} points over ${c.tasks} shared ${c.tasks === 1 ? 'task' : 'tasks'}, ${pEquals(c.pValue)}${c.pValue < 0.05 ? '' : ', which is not a clear difference'}.`);
  }
  if (controls.length) out.push('', subjects.length ? '<details><summary>Control subjects</summary>' : 'Control subjects, which test the bench itself:', '', ...table(controls), ...(subjects.length ? ['', '</details>'] : []));
  return `${out.join('\n')}\n`;
}

/** "<" is escaped so that model output containing "</script>" cannot break out of the data block. */
export const embedJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

export async function writeDashboard(journal: Journal, report: Report): Promise<string> {
  const traces: Record<string, Trace> = {};
  for (const r of report.results) {
    const trace = await journal.trace(r.key);
    if (trace) traces[r.key] = trace;
  }
  const template = await fs.readFile(path.join(PROJECT_ROOT, 'assets/dashboard.html'), 'utf8');
  // The report is one file that works offline and can be sent to anyone, so its typefaces travel inside it.
  const font = async (name: string): Promise<string> => `data:font/woff2;base64,${await fs.readFile(path.join(PROJECT_ROOT, `assets/fonts/red-hat-${name}-latin-wght-normal.woff2`), 'base64')}`;
  const [display, text] = await Promise.all([font('display'), font('text')]);
  const file = path.join(journal.dir, 'report.html');
  await fs.writeFile(file, template.replace('__DISPLAY_FONT__', display).replace('__TEXT_FONT__', text).replace('"__DATA__"', () => embedJson({ ...report, unfinished: unfinished(report), traces })));
  return file;
}
