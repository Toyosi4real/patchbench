import { existsSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgent, SYSTEM_PROMPT } from './agent.ts';
import { gradeStart } from './baseline.ts';
import { classify, grade, isProtected } from './grader.ts';
import { Journal, type Manifest, type Trace } from './journal.ts';
import { forEachLimit } from './limit.ts';
import { missingSetup } from './preflight.ts';
import { Budget } from './pricing.ts';
import { isScored } from './report.ts';
import { AnthropicConversation } from './providers/anthropic.ts';
import { runClaudeCode } from './providers/claude-code.ts';
import { OpenAICompatibleConversation } from './providers/openai-compatible.ts';
import { ScriptedConversation } from './providers/scripted.ts';
import { mulberry32, seedFrom } from './stats.ts';
import { killLiveGroups, stopStrays } from './sandbox.ts';
import { PROJECT_ROOT } from './tasks.ts';
import { ToolBox } from './tools.ts';
import type { AgentRun, BenchConfig, Conversation, ModelSpec, ScriptName, Task, TestOutcome, TrialResult } from './types.ts';
import { changes, materialize, removeTree, snapshot, unlock } from './workspace.ts';

export interface Job { key: string; model: ModelSpec; task: Task; trial: number }

/** Shuffled with a fixed seed, so time-of-day effects do not line up with one model. */
export function planJobs(config: BenchConfig, tasks: Task[], done: Set<string>): Job[] {
  const jobs: Job[] = [];
  for (let trial = 1; trial <= config.trials; trial++) {
    const round = config.models.flatMap((model) => tasks.map((task) => ({ key: `${model.id}__${task.id}__${trial}`, model, task, trial })));
    const random = mulberry32(seedFrom(`round-${trial}`));
    for (let i = round.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [round[i], round[j]] = [round[j]!, round[i]!];
    }
    jobs.push(...round);
  }
  return jobs.filter((job) => !done.has(job.key));
}

const tempRoots = new Set<string>();

export async function withTempRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-')));
  tempRoots.add(root);
  try { return await fn(root); } finally { await removeTree(root); tempRoots.delete(root); }
}

/** For an interrupted run, where nothing asynchronous can finish: stop what was started and remove its folders. */
export function abandon(): void {
  killLiveGroups();
  for (const root of tempRoots) {
    // A command that is still ending can write a last file while its folder is being deleted, so this may take a few tries.
    for (let attempt = 0; attempt < 20 && existsSync(root); attempt++) {
      if (attempt) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      try { rmSync(root, { recursive: true, force: true }); } catch { /* tried again, and in the end left for the system to clear */ }
    }
  }
}

function converse(model: ModelSpec, task: Task, trial: number): Conversation {
  switch (model.provider) {
    case 'anthropic': return new AnthropicConversation(model, SYSTEM_PROMPT, task.prompt);
    case 'openai-compatible': return new OpenAICompatibleConversation(model, SYSTEM_PROMPT, task.prompt);
    case 'scripted': return new ScriptedConversation(model.model as ScriptName, task, trial);
    case 'claude-code': throw new Error('claude-code runs its own loop');
  }
}

/** Far above any task's source, and small enough to keep in a trace. */
const WORKSPACE_LIMIT = { maxFileBytes: 1_000_000, maxTotalBytes: 8_000_000 };

export async function runTrial(job: Job, config: BenchConfig, budget: Budget, baseline: TestOutcome[], tmpRoot: string): Promise<Trace> {
  const started = performance.now();
  const trialRoot = path.join(tmpRoot, job.key);
  const ws = path.join(trialRoot, 'ws');
  const tmp = path.join(trialRoot, 'tmp');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(tmp);
  const before = await snapshot(path.join(job.task.dir, 'workspace'));
  await materialize(before, ws);

  const signal = AbortSignal.timeout(config.trialTimeoutSec * 1000);
  let run: AgentRun;
  try {
    if (job.model.provider === 'claude-code') {
      // Trials running side by side share what is left; given all of it each, six could spend six times the limit.
      const allowance = budget.hold(config.concurrency);
      let cost: number | null = null;
      try {
        run = await runClaudeCode(job.model, `${SYSTEM_PROMPT}\n\n${job.task.prompt}`, ws, Math.max(0.01, allowance), signal);
        cost = run.costUsd;
      } finally { budget.settle(allowance, cost); }
    } else {
      const tools = new ToolBox({ writable: [ws, tmp], hidden: [tmpRoot, PROJECT_ROOT] }, config.commandTimeoutSec * 1000);
      run = await runAgent(converse(job.model, job.task, job.trial), tools, job.model, { maxSteps: config.maxSteps, signal, budget });
    }
  } catch (error) {
    // For example a missing API key: the client could not even be created.
    run = { stop: 'infra_error', steps: [], stepCount: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null, servedModels: [], error: error instanceof Error ? error.message : String(error) };
  }
  const agentMs = Math.round(performance.now() - started);

  // Before the files are read, so that nothing is still writing to them.
  if (run.steps.some((step) => step.tools.some((tool) => tool.name === 'run_command'))) await stopStrays(trialRoot);
  await unlock(ws);
  const after = await snapshot(ws, WORKSPACE_LIMIT);
  const diff = changes(before, after);
  const sourceChanged = diff.some((c) => !isProtected(c.file));
  const tests = run.stop === 'infra_error' ? [] : sourceChanged ? await grade(job.task, after, trialRoot, tmpRoot) : baseline;
  if (sourceChanged) await stopStrays(trialRoot);
  await removeTree(trialRoot);

  const { steps, ...summary } = run;
  const result: TrialResult = {
    key: job.key, modelId: job.model.id, taskId: job.task.id, trial: job.trial,
    outcome: classify(tests, baseline, run.stop, sourceChanged),
    tests, touchedTests: diff.some((c) => c.file.startsWith('test/')), durationMs: agentMs, ...summary,
  };
  return { result, steps, changes: diff };
}

export interface BenchSummary { results: TrialResult[]; notStarted: number; errors: number; spent: number; /** Attempts whose cost is unknown, which `spent` therefore lacks. */ unpriced: number }

export async function runBench(runId: string, runDir: string, config: BenchConfig, tasks: Task[], log: (line: string) => void): Promise<BenchSummary> {
  const journal = new Journal(runDir);
  const release = await journal.lock();
  try { return await runLocked(journal, runId, config, tasks, log); } finally { await release(); }
}

async function runLocked(journal: Journal, runId: string, config: BenchConfig, tasks: Task[], log: (line: string) => void): Promise<BenchSummary> {
  const manifest: Manifest = {
    version: 1, runId, createdAt: new Date().toISOString(), node: process.version, platform: process.platform, config,
    tasks: tasks.map(({ id, title, category, difficulty, hash }) => ({ id, title, category, difficulty, hash })),
  };
  await journal.open(manifest);
  const attempts = await journal.attempts();
  // Exactly the trials the report scores: one that was solved as the budget ran out counts there, so it is not paid for again.
  const done = new Set((await journal.results()).filter(isScored).map((r) => r.key));
  const jobs = planJobs(config, tasks, done);
  // Checked before anything is spent: otherwise every trial of that model would fail while the others were paid for.
  const missing = (await Promise.all(config.models.filter((model) => jobs.some((job) => job.model.id === model.id)).map(missingSetup))).filter((problem) => problem !== null);
  if (missing.length) throw new Error(`The run cannot start:\n  - ${missing.join('\n  - ')}`);
  const budget = new Budget(config.maxCostUsd, attempts.reduce((sum, r) => sum + (r.costUsd ?? 0), 0));
  log(`${jobs.length} ${jobs.length === 1 ? 'trial' : 'trials'} to run, ${done.size} already done. Spending limit $${config.maxCostUsd.toFixed(2)}.`);

  let notStarted = 0;
  await withTempRoot(async (tmpRoot) => {
    const baselines = new Map<string, TestOutcome[]>();
    // Only tasks with a trial left to run: grading broken starting code can take over a minute the first time.
    const waiting = tasks.filter((task) => jobs.some((job) => job.task.id === task.id));
    await forEachLimit(waiting, config.concurrency, async (task) => {
      baselines.set(task.id, await gradeStart(task, tmpRoot));
    });
    let finished = 0;
    await forEachLimit(jobs, config.concurrency, async (job) => {
      if (budget.exhausted) { notStarted++; return; }
      const trace = await runTrial(job, config, budget, baselines.get(job.task.id)!, tmpRoot);
      await journal.record(trace);
      const r = trace.result;
      const passed = r.tests.filter((t) => t.passed).length;
      log(`[${++finished}/${jobs.length}] ${r.outcome.padEnd(11)} ${job.model.id} · ${job.task.id} #${job.trial} · ${passed}/${r.tests.length} tests · ${(r.durationMs / 1000).toFixed(1)}s${r.error ? ` · ${r.error.slice(0, 160)}` : ''}`);
    });
  });
  if (notStarted) log(`Spending limit reached. ${notStarted} ${notStarted === 1 ? 'trial was' : 'trials were'} not started.`);
  const results = await journal.results();
  // Left unscored, these would otherwise pass unnoticed in a run that looks complete.
  const wanted = new Set(planJobs(config, tasks, new Set()).map((job) => job.key));
  const failed = results.filter((r) => r.outcome === 'infra_error' && wanted.has(r.key));
  if (failed.length) {
    const reasons = [...new Set(failed.map((r) => r.error?.split('\n')[0]?.slice(0, 200) ?? 'no reason was given'))];
    log(`${failed.length} ${failed.length === 1 ? 'trial' : 'trials'} could not run and ${failed.length === 1 ? 'is' : 'are'} not scored: ${reasons.slice(0, 3).join('; ')}${reasons.length > 3 ? `; and ${reasons.length - 3} more reasons` : ''}. Run the same command again to retry.`);
  }
  const controls = new Set(config.models.filter((model) => model.provider === 'scripted').map((model) => model.id));
  const unpriced = (await journal.attempts()).filter((r) => r.costUsd === null && !controls.has(r.modelId)).length;
  return { results, notStarted, errors: failed.length, spent: budget.spent, unpriced };
}
