import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import type { ModelSpec } from './types.ts';

const canRun = (file: string): boolean => {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
};

/** What is missing on this machine for a model to run at all, or null. Asks nothing of the provider and costs nothing. */
export function missingSetup(model: ModelSpec): string | null {
  if (model.apiKeyEnv && !process.env[model.apiKeyEnv]) return `${model.id}: the environment variable ${model.apiKeyEnv} (apiKeyEnv) is not set`;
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
