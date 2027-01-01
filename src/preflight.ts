import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import type { ModelSpec } from './types.ts';

const canRun = (file: string): boolean => {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
};

/**
 * Whether the Claude API client finds a key or sign-in. The client looks in several places, so it is asked to prepare
 * a request that is never sent: without credentials it stops before getting that far.
 */
async function hasAnthropicCredentials(): Promise<boolean> {
  let reached = false;
  const client = new Anthropic({ maxRetries: 0, fetch: async () => { reached = true; return new Response('{}', { headers: { 'content-type': 'application/json' } }); } });
  try { await client.models.list(); return true; } catch { return reached; }
}

/** What is missing on this machine for a model to run at all, or null. Asks nothing of the provider and costs nothing. */
export async function missingSetup(model: ModelSpec): Promise<string | null> {
  if (model.apiKeyEnv && !process.env[model.apiKeyEnv]) return `${model.id}: the environment variable ${model.apiKeyEnv} (apiKeyEnv) is not set`;
  if (model.provider === 'anthropic' && !await hasAnthropicCredentials()) return `${model.id}: no key or sign-in for the Claude API was found. Set ANTHROPIC_API_KEY, or run: ant auth login`;
  if (model.provider !== 'claude-code') return null;
  const binary = model.binary ?? 'claude';
  if (binary.includes('/')) {
    // Each trial starts the CLI in its own folder, so a relative path would point to nothing.
    if (!path.isAbsolute(binary)) return `${model.id}: binary must be a full path or a command name, not "${binary}"`;
    return canRun(binary) ? null : `${model.id}: there is no program at ${binary}`;
  }
  const found = (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && canRun(path.join(dir, binary)));
  return found ? null : `${model.id}: the command "${binary}" was not found. Install Claude Code, or set binary to its full path`;
}
