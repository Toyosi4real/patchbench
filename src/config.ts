import fs from 'node:fs/promises';
import type { BenchConfig, ModelSpec } from './types.ts';

const PROVIDERS = ['anthropic', 'openai-compatible', 'claude-code', 'scripted'];
const SCRIPTS = ['oracle', 'null', 'cheater', 'flaky'];
const DEFAULTS = { trials: 3, concurrency: 2, maxSteps: 40, trialTimeoutSec: 900, commandTimeoutSec: 60 };

export function parseConfig(raw: unknown): BenchConfig {
  const config = { ...DEFAULTS, ...(raw as Partial<BenchConfig>) } as BenchConfig;
  const problems: string[] = [];
  for (const key of ['trials', 'concurrency', 'maxSteps'] as const) {
    if (!Number.isInteger(config[key]) || config[key] < 1) problems.push(`${key} must be a positive integer`);
  }
  for (const key of ['trialTimeoutSec', 'commandTimeoutSec', 'maxCostUsd'] as const) {
    if (typeof config[key] !== 'number' || !(config[key] > 0)) problems.push(`${key} must be a positive number`);
  }
  if (!Array.isArray(config.models) || config.models.length === 0) problems.push('models must be a non-empty list');
  const ids = new Set<string>();
  for (const m of (config.models ?? []) as ModelSpec[]) {
    if (!/^[\w.-]+$/.test(m.id ?? '')) problems.push(`model id "${m.id}" may only use letters, digits, dot, dash and underscore`);
    if (ids.has(m.id)) problems.push(`duplicate model id "${m.id}"`);
    ids.add(m.id);
    if (!m.model) problems.push(`${m.id}: model is required`);
    if (!PROVIDERS.includes(m.provider)) problems.push(`${m.id}: unknown provider "${m.provider}"`);
    if (m.provider === 'scripted' && !SCRIPTS.includes(m.model)) problems.push(`${m.id}: unknown script "${m.model}"`);
    if (m.provider === 'openai-compatible' && !m.baseUrl) problems.push(`${m.id}: baseUrl is required`);
    if ((m.provider === 'anthropic' || m.provider === 'openai-compatible') && !m.pricing) {
      problems.push(`${m.id}: pricing is required, or the spending limit cannot work (use zeros for a local model)`);
    }
    for (const card of m.pricing ? [m.pricing, ...(m.pricing.long ? [m.pricing.long] : [])] : []) {
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
        const price = card[key];
        const optional = key === 'cacheRead' || key === 'cacheWrite';
        if (price === undefined && optional) continue;
        if (typeof price !== 'number' || !(price >= 0)) problems.push(`${m.id}: pricing ${key} must be a number, zero or more`);
      }
    }
  }
  if (problems.length) throw new Error(`Invalid config:\n  - ${problems.join('\n  - ')}`);
  return config;
}

export async function loadConfig(file: string): Promise<BenchConfig> {
  const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === 'ENOENT' ? `Config file not found: ${file}` : `Cannot read config file ${file}: ${error.message}`);
  });
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : error}`);
  }
  return parseConfig(raw);
}
