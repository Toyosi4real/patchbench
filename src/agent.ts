import { requestCost, type Budget } from './pricing.ts';
import type { ToolBox } from './tools.ts';
import { addUsage, ProviderError, zeroUsage, type AgentRun, type AgentStop, type Conversation, type ModelSpec, type ToolResult, type TraceStep } from './types.ts';

export const SYSTEM_PROMPT = `You are fixing code in a small JavaScript project. Use the tools to inspect the files, make the change that is asked for, and check your work.
Your source files are graded by tests you cannot see, which cover everything the request describes. Changes to files under test/ are discarded. No packages can be installed.
When the work is complete, reply with a short summary and no tool calls.`;

const TRACE_LIMIT = 6_000;
const clip = (s: string): string => (s.length > TRACE_LIMIT ? `${s.slice(0, TRACE_LIMIT)}\n[... clipped in trace]` : s);

export interface AgentOptions { maxSteps: number; signal: AbortSignal; budget: Budget }

/** The provider-neutral tool loop. Every way it can end maps to exactly one AgentStop. */
export async function runAgent(conversation: Conversation, tools: ToolBox, model: ModelSpec, options: AgentOptions): Promise<AgentRun> {
  const steps: TraceStep[] = [];
  const served = new Set<string>();
  let usage = zeroUsage();
  let cost: number | null = 0;
  const finish = (stop: AgentStop, error?: string): AgentRun => ({
    stop, steps, stepCount: steps.length, usage, costUsd: cost, servedModels: [...served], ...(error ? { error } : {}),
  });

  let pending: ToolResult[] | null = null;
  while (steps.length < options.maxSteps) {
    if (options.signal.aborted) return finish('timeout');
    if (options.budget.exhausted) return finish('budget');
    const started = performance.now();
    let turn;
    try {
      turn = await conversation.next(pending, options.signal);
    } catch (error) {
      if (options.signal.aborted && !(error instanceof ProviderError)) return finish('timeout');
      return finish('infra_error', error instanceof Error ? error.message : String(error));
    }
    const step: TraceStep = { text: clip(turn.text), latencyMs: Math.round(performance.now() - started), usage: turn.usage, tools: [] };
    steps.push(step);
    served.add(turn.servedModel);
    usage = addUsage(usage, turn.usage);
    const spent = requestCost(turn.usage, model.pricing);
    cost = cost === null || spent === null ? null : cost + spent;
    options.budget.add(spent);

    if (turn.stop === 'refusal') return finish('refusal');
    // A cut-off reply can hold half-written tool calls, so none of them are run.
    if (turn.stop === 'truncated') return finish('truncated');
    if (turn.toolCalls.length === 0) return finish('finished');

    pending = [];
    // In order, not in parallel: a model may write a file and test it in the same turn.
    for (const call of turn.toolCalls) {
      const toolStarted = performance.now();
      const result = await tools.execute(call, options.signal);
      pending.push({ id: call.id, ...result });
      step.tools.push({
        name: call.name, input: clip(JSON.stringify(call.input) ?? ''), output: clip(result.content),
        isError: result.isError, ms: Math.round(performance.now() - toolStarted),
      });
    }
  }
  return finish('step_limit');
}
