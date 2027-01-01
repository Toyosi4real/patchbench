import fs from 'node:fs/promises';
import type { BenchConfig } from './types.ts';

const PROVIDERS = ['anthropic', 'openai-compatible', 'claude-code', 'scripted'];
const SCRIPTS = ['oracle', 'null', 'cheater', 'flaky'];
const DEFAULTS = { trials: 3, concurrency: 2, maxSteps: 40, trialTimeoutSec: 900, commandTimeoutSec: 60 };

const MODEL_KEYS = ['id', 'provider', 'model', 'effort', 'pricing', 'baseUrl', 'apiKeyEnv', 'extraBody', 'binary'];
/** Settings each provider acts on, beyond id, provider and model. Any other would be accepted and then ignored. */
const USED: Record<string, string[]> = {
  anthropic: ['effort', 'pricing'],
  'openai-compatible': ['pricing', 'baseUrl', 'apiKeyEnv', 'extraBody'],
  'claude-code': ['effort', 'binary'],
  scripted: [],
};
const UNUSED_HINT: Record<string, string> = {
  'openai-compatible.effort': 'servers name this differently, so send it through extraBody, such as { "reasoning_effort": "high" }',
  'claude-code.pricing': 'Claude Code reports its own cost',
};
const PRICE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** A misspelled setting would otherwise be ignored and its default used without a word. */
const unknownKeys = (value: object, known: string[]): string[] => Object.keys(value).filter((key) => !known.includes(key));

const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseConfig(raw: unknown): BenchConfig {
  if (!isRecord(raw)) throw new Error('Invalid config: it must be a JSON object, such as { "maxCostUsd": 1, "models": [...] }');
  const config = { ...DEFAULTS, ...(raw as Partial<BenchConfig>) } as BenchConfig;
  const problems: string[] = [];
  for (const key of ['trials', 'concurrency', 'maxSteps'] as const) {
    if (!Number.isInteger(config[key]) || config[key] < 1) problems.push(`${key} must be a positive integer`);
  }
  for (const key of ['trialTimeoutSec', 'commandTimeoutSec', 'maxCostUsd'] as const) {
    if (typeof config[key] !== 'number' || !(config[key] > 0)) problems.push(`${key} must be a positive number`);
  }
  for (const key of ['trialTimeoutSec', 'commandTimeoutSec'] as const) {
    // Timers hold at most 2^31 milliseconds. Anything longer would run out at once instead of never.
    if (config[key] > 2_000_000) problems.push(`${key} must be at most 2000000, which is 23 days`);
  }
  for (const key of unknownKeys(raw as object, ['models', 'maxCostUsd', ...Object.keys(DEFAULTS)])) problems.push(`unknown setting "${key}"`);
  if (!Array.isArray(config.models) || config.models.length === 0) problems.push('models must be a non-empty list');
  const ids = new Set<string>();
  for (const [index, m] of (Array.isArray(config.models) ? config.models : []).entries()) {
    if (!isRecord(m)) { problems.push(`models[${index}] must be an object with id, provider and model`); continue; }
    // A number would pass the pattern, and its results would then be taken for damaged ones and paid for again.
    if (typeof m.id !== 'string' || !/^[\w.-]+$/.test(m.id)) problems.push(`model id ${typeof m.id === 'string' ? `"${m.id}"` : `${JSON.stringify(m.id)} must be text, and`} may only use letters, digits, dot, dash and underscore`);
    // Traces are files named after the model, and most Macs do not tell "A" from "a" in a file name.
    const name = String(m.id).toLowerCase();
    if (ids.has(name)) problems.push(`duplicate model id "${m.id}"${config.models.filter((x) => x?.id === m.id).length > 1 ? '' : ': it differs from another only in capital letters, and their saved files would overwrite each other'}`);
    ids.add(name);
    for (const key of unknownKeys(m, MODEL_KEYS)) problems.push(`${m.id}: unknown setting "${key}"`);
    if (m.effort !== undefined && !EFFORTS.includes(m.effort)) problems.push(`${m.id}: effort must be one of ${EFFORTS.join(', ')}`);
    if (typeof m.model !== 'string' || !m.model) problems.push(`${m.id}: model is required, as text`);
    if (!PROVIDERS.includes(m.provider)) problems.push(`${m.id}: unknown provider "${m.provider}"`);
    for (const key of PROVIDERS.includes(m.provider) ? MODEL_KEYS.slice(3).filter((k) => (m as never)[k] !== undefined && !USED[m.provider]!.includes(k)) : []) {
      const hint = UNUSED_HINT[`${m.provider}.${key}`];
      problems.push(`${m.id}: ${key} has no effect with the ${m.provider} provider${hint ? `: ${hint}` : ''}`);
    }
    for (const key of ['baseUrl', 'apiKeyEnv', 'binary'] as const) if (m[key] !== undefined && (typeof m[key] !== 'string' || !m[key])) problems.push(`${m.id}: ${key} must be text`);
    if (typeof m.baseUrl === 'string' && m.baseUrl && !/^https?:$/.test(URL.parse(m.baseUrl)?.protocol ?? '')) problems.push(`${m.id}: baseUrl must be a full http or https address, such as http://localhost:11434/v1`);
    if (m.extraBody !== undefined && !isRecord(m.extraBody)) problems.push(`${m.id}: extraBody must be an object of request fields`);
    if (m.provider === 'scripted' && !SCRIPTS.includes(m.model)) problems.push(`${m.id}: unknown script "${m.model}"`);
    if (m.provider === 'openai-compatible' && !m.baseUrl) problems.push(`${m.id}: baseUrl is required`);
    if ((m.provider === 'anthropic' || m.provider === 'openai-compatible') && !m.pricing) {
      problems.push(`${m.id}: pricing is required, or the spending limit cannot work (use zeros for a local model)`);
    }
    if (m.pricing !== undefined && !isRecord(m.pricing)) { problems.push(`${m.id}: pricing must be an object with input and output prices`); continue; }
    const long = m.pricing?.long;
    if (long !== undefined && !isRecord(long)) problems.push(`${m.id}: pricing long must be an object with above, input and output`);
    const cards: [string, Record<string, unknown>, string[]][] = m.pricing ? [['pricing', m.pricing as never, [...PRICE_KEYS, 'long']], ...(isRecord(long) ? [['pricing long', long as never, [...PRICE_KEYS, 'above']] as [string, Record<string, unknown>, string[]]] : [])] : [];
    for (const [name, card, known] of cards) {
      // A misspelled price would otherwise be charged at the input rate, or not at all.
      for (const key of unknownKeys(card, known)) problems.push(`${m.id}: unknown ${name} setting "${key}"`);
      for (const key of PRICE_KEYS) {
        const price = card[key];
        const optional = key === 'cacheRead' || key === 'cacheWrite';
        if (price === undefined && optional) continue;
        if (typeof price !== 'number' || !(price >= 0)) problems.push(`${m.id}: ${name} ${key} must be a number, zero or more`);
      }
    }
    if (isRecord(long) && (typeof long!.above !== 'number' || !(long!.above > 0))) problems.push(`${m.id}: pricing long above must be a positive number of tokens, or the long-prompt prices are never used`);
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
