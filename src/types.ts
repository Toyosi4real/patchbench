export interface Pricing {
  /** US dollars per million tokens. */
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** A second rate card used when a single prompt is longer than `above` tokens. */
  long?: { above: number; input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

export type ProviderName = 'anthropic' | 'openai-compatible' | 'claude-code' | 'scripted';
export type ScriptName = 'oracle' | 'null' | 'cheater' | 'flaky';

export interface ModelSpec {
  /** Unique within a config. Used in result keys and file names. */
  id: string;
  provider: ProviderName;
  model: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  pricing?: Pricing;
  /** openai-compatible only. */
  baseUrl?: string;
  apiKeyEnv?: string;
  extraBody?: Record<string, unknown>;
  /** claude-code only: path to the CLI. */
  binary?: string;
}

export interface BenchConfig {
  models: ModelSpec[];
  trials: number;
  concurrency: number;
  maxSteps: number;
  /** Wall-clock ceiling for one trial, enforced whatever the model is doing. */
  trialTimeoutSec: number;
  commandTimeoutSec: number;
  /** Spending ceiling for the whole run. */
  maxCostUsd: number;
}

export interface Task {
  id: string;
  title: string;
  category: string;
  difficulty: 'medium' | 'hard' | 'expert';
  prompt: string;
  dir: string;
  visibleTests: string[];
  hiddenTests: string[];
  /** Content hash over every task file, so changed tasks are never mixed. */
  hash: string;
}

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

export interface ToolCall { id: string; name: string; input: unknown; parseError?: string }
export interface ToolResult { id: string; content: string; isError: boolean }

export type TurnStop = 'tool' | 'end' | 'truncated' | 'refusal';
export interface ModelTurn {
  text: string;
  toolCalls: ToolCall[];
  stop: TurnStop;
  usage: Usage;
  servedModel: string;
}

/** One conversation. Implementations own their history and only ever append to it. */
export interface Conversation {
  next(results: ToolResult[] | null, signal: AbortSignal): Promise<ModelTurn>;
}

/** The provider was failing when the trial ended. Even if time also ran out, that says nothing about the model. */
export class ProviderError extends Error {}

export type AgentStop =
  | 'finished' | 'step_limit' | 'timeout' | 'budget' | 'truncated' | 'refusal' | 'infra_error';

export interface TraceStep {
  text: string;
  latencyMs: number;
  usage: Usage;
  tools: { name: string; input: string; output: string; isError: boolean; ms: number }[];
}

export interface AgentRun {
  stop: AgentStop;
  steps: TraceStep[];
  stepCount: number;
  usage: Usage;
  costUsd: number | null;
  servedModels: string[];
  error?: string;
}

export interface TestOutcome { name: string; suite: 'visible' | 'hidden'; passed: boolean; error?: string }

export type Outcome = 'solved' | 'regression' | 'partial' | 'failed' | 'no_change' | 'infra_error';

export interface TrialResult {
  key: string;
  modelId: string;
  taskId: string;
  trial: number;
  outcome: Outcome;
  stop: AgentStop;
  tests: TestOutcome[];
  touchedTests: boolean;
  usage: Usage;
  costUsd: number | null;
  durationMs: number;
  stepCount: number;
  servedModels: string[];
  error?: string;
}

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input, output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
});
