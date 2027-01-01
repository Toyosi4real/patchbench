import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { TOOLS } from '../tools.ts';
import { ProviderError, type Conversation, type ModelSpec, type ModelTurn, type ToolCall, type ToolResult } from '../types.ts';

interface WireToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
interface WireResponse {
  model?: string;
  choices?: { finish_reason: string | null; message: { content?: string | null; refusal?: string | null; tool_calls?: WireToolCall[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  /** Some gateways report an upstream failure in the body of a 200 response. */
  error?: { message?: unknown; code?: unknown } | string;
}

const MAX_ATTEMPTS = 5;

interface Reply { status: number; retryAfter: string | undefined; movedTo: string | undefined; text: string }

/**
 * Not fetch, which gives up when a reply takes more than five minutes to begin. A large local model can take
 * longer than that, and trying again only starts it over. Here the trial's own time limit is the only one.
 */
function post(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const { request } = url.startsWith('https:') ? https : http;
    request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, signal }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('error', reject)
        .on('end', () => resolve({ status: response.statusCode!, retryAfter: response.headers['retry-after'], movedTo: response.headers.location, text }));
    }).on('error', reject).end(body);
  });
}

export function parseToolCall(call: WireToolCall): ToolCall {
  try {
    return { id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}') };
  } catch {
    return { id: call.id, name: call.function.name, input: call.function.arguments, parseError: 'Tool arguments were not valid JSON' };
  }
}

/** A web page with status 200 is what a wrong address usually returns, and asking again would return it again. */
function parseReply(text: string, baseUrl: string): WireResponse {
  let reply: unknown;
  try { reply = JSON.parse(text); } catch { /* reported below */ }
  if (typeof reply === 'object' && reply !== null) return reply;
  // Anything else may be a reply that was cut short, which is worth another try.
  const Kind = text.trimStart().startsWith('<') ? FatalError : Error;
  throw new Kind(`The server did not reply in the Chat Completions format. Check baseUrl (${baseUrl}), which usually ends in /v1. It sent: ${text.trim().slice(0, 200) || 'nothing'}`);
}

/** A refused connection to localhost, tried over IPv4 and IPv6, arrives as an error with an empty message. */
function connectionProblem(error: unknown, baseUrl: string): string {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === 'ECONNREFUSED') return `Nothing answers at ${baseUrl}. Is the server running?`;
  if (code === 'ENOTFOUND') return `The server in ${baseUrl} was not found. Check baseUrl and the network connection`;
  return message || code || String(error);
}

/** Any server that speaks the Chat Completions format: OpenAI, OpenRouter, Ollama, vLLM and others. */
export class OpenAICompatibleConversation implements Conversation {
  readonly #spec: ModelSpec;
  readonly #messages: Record<string, unknown>[];
  readonly #baseDelayMs: number;
  readonly #key: string | undefined;

  constructor(spec: ModelSpec, system: string, prompt: string, baseDelayMs = 1000) {
    if (!spec.baseUrl) throw new Error(`${spec.id}: baseUrl is required`);
    // Sending the request without the key would only come back as a 401 from every trial.
    if (spec.apiKeyEnv && !process.env[spec.apiKeyEnv]) throw new Error(`${spec.id}: the environment variable ${spec.apiKeyEnv} (apiKeyEnv) is not set`);
    this.#key = spec.apiKeyEnv ? process.env[spec.apiKeyEnv] : undefined;
    this.#spec = spec;
    this.#baseDelayMs = baseDelayMs;
    this.#messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
  }

  async next(results: ToolResult[] | null, signal: AbortSignal): Promise<ModelTurn> {
    for (const r of results ?? []) this.#messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    const body = await this.#post({
      ...this.#spec.extraBody,
      model: this.#spec.model,
      messages: this.#messages,
      tools: TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
    }, signal);
    const choice = body.choices?.[0];
    if (!choice) throw new Error('Response had no choices');
    const { pricing } = this.#spec;
    // Counted as nothing, the spending limit would never be reached.
    if (body.usage?.prompt_tokens === undefined && pricing && (pricing.input > 0 || pricing.output > 0)) {
      throw new Error('The server does not say how many tokens a reply used, so the spending limit cannot work. If it costs nothing, set its prices to 0');
    }
    this.#messages.push({ role: 'assistant', ...choice.message });
    const calls = choice.message.tool_calls ?? [];
    const cached = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const refused = choice.finish_reason === 'content_filter' || Boolean(choice.message.refusal);
    return {
      text: choice.message.content ?? choice.message.refusal ?? '',
      toolCalls: calls.map(parseToolCall),
      stop: refused ? 'refusal' : choice.finish_reason === 'length' ? 'truncated' : calls.length ? 'tool' : 'end',
      usage: { input: (body.usage?.prompt_tokens ?? 0) - cached, output: body.usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
      servedModel: body.model ?? this.#spec.model,
    };
  }

  async #post(body: unknown, signal: AbortSignal): Promise<WireResponse> {
    const key = this.#key;
    const text = JSON.stringify(body);
    let failure = '';
    for (let attempt = 1; ; attempt++) {
      let retryAfterMs = 0;
      try {
        const response = await post(`${this.#spec.baseUrl!.replace(/\/$/, '')}/chat/completions`, { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, text, signal);
        let { status } = response;
        if (status >= 200 && status < 300) {
          const reply = parseReply(response.text, this.#spec.baseUrl!);
          if (!reply.error || reply.choices?.length) return reply;
          const detail = typeof reply.error === 'string' ? { message: reply.error } : reply.error;
          status = Number(detail.code) || 502;
          failure = `The server reported an error${Number(detail.code) ? ` (${detail.code})` : ''}: ${String(detail.message ?? JSON.stringify(detail)).slice(0, 400)}`;
        } else {
          // The key goes only to the address in the config, so a redirect is reported and not followed.
          failure = `HTTP ${status}: ${status < 400 && response.movedTo ? `the server has moved. Set baseUrl so that requests go to ${response.movedTo}` : response.text.slice(0, 400)}`;
        }
        if (status !== 429 && status !== 408 && status < 500) throw new FatalError(failure);
        retryAfterMs = Number(response.retryAfter ?? 0) * 1000 || 0;
      } catch (error) {
        if (error instanceof FatalError) throw error;
        // Without an earlier failure the model was only slow. After one, the time went on a provider in trouble.
        if (signal.aborted) throw failure ? new ProviderError(`The time limit passed while trying again. ${failure}`) : error;
        failure = connectionProblem(error, this.#spec.baseUrl!);
      }
      if (attempt === MAX_ATTEMPTS) throw new Error(`Gave up after ${attempt} attempts. ${failure}`);
      const backoff = this.#baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random());
      await sleep(Math.max(retryAfterMs, backoff), undefined, { signal }).catch(() => { throw new ProviderError(`The time limit passed while waiting to try again. ${failure}`); });
    }
  }
}

class FatalError extends Error {}
