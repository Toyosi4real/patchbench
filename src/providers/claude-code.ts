import { spawn } from 'node:child_process';
import { trackGroup } from '../sandbox.ts';
import type { AgentRun, ModelSpec, Usage } from '../types.ts';
import { zeroUsage } from '../types.ts';

interface CliResult {
  is_error?: boolean; subtype?: string; result?: string; num_turns?: number; total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

/**
 * Runs the Claude Code CLI as a complete agent, using whatever sign-in it already has.
 * It brings its own prompt and tools, so it is a different system from the API rows.
 * Restricted mode keeps it to file tools inside the workspace, with no shell or network.
 */
export function claudeCodeArgs(spec: ModelSpec, maxCostUsd: number): string[] {
  return [
    '-p', '--output-format', 'json', '--model', spec.model,
    '--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence',
    '--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits',
    '--max-budget-usd', maxCostUsd.toFixed(2),
    ...(spec.effort ? ['--effort', spec.effort] : []),
  ];
}

export async function runClaudeCode(
  spec: ModelSpec, prompt: string, cwd: string, maxCostUsd: number, signal: AbortSignal,
): Promise<AgentRun> {
  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
    const child = spawn(spec.binary ?? 'claude', claudeCodeArgs(spec, maxCostUsd), { cwd, detached: true, stdio: 'pipe' });
    trackGroup(child);
    let out = '';
    let err = '';
    const kill = (): void => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true });
    // Decoded as a stream, since a character can be split between two chunks.
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    child.stdin.on('error', () => { /* the process ended before reading the prompt */ });
    // A helper it left behind could hold its output open, and a finished trial would then wait until it ran out of time.
    child.on('exit', kill);
    child.on('error', (error) => resolve({ stdout: out, stderr: error.message, code: null }));
    child.on('close', (exit) => { signal.removeEventListener('abort', kill); resolve({ stdout: out, stderr: err, code: exit }); });
    child.stdin.end(prompt);
  });
  const blank: AgentRun = { stop: 'infra_error', steps: [], stepCount: 0, usage: zeroUsage(), costUsd: null, servedModels: [] };
  if (signal.aborted) return { ...blank, stop: 'timeout' };
  let parsed: CliResult;
  try {
    parsed = JSON.parse(stdout) as CliResult;
  } catch {
    return { ...blank, error: `Claude Code exited with ${code}: ${(stderr || stdout).slice(0, 400)}` };
  }
  const usage: Usage = {
    input: parsed.usage?.input_tokens ?? 0, output: parsed.usage?.output_tokens ?? 0,
    cacheRead: parsed.usage?.cache_read_input_tokens ?? 0, cacheWrite: parsed.usage?.cache_creation_input_tokens ?? 0,
  };
  const overBudget = parsed.subtype === 'error_max_budget_usd';
  const failed = Boolean(parsed.is_error) && !overBudget;
  return {
    stop: overBudget ? 'budget' : failed ? 'infra_error' : 'finished',
    steps: [{ text: parsed.result ?? '', latencyMs: 0, usage, tools: [] }],
    stepCount: parsed.num_turns ?? 1,
    usage,
    costUsd: parsed.total_cost_usd ?? null,
    servedModels: Object.keys(parsed.modelUsage ?? {}),
    ...(failed ? { error: (parsed.result ?? parsed.subtype ?? 'unknown error').slice(0, 400) } : {}),
  };
}
