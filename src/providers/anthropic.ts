import Anthropic from '@anthropic-ai/sdk';
import { TOOLS } from '../tools.ts';
import { ProviderError, type Conversation, type ModelSpec, type ModelTurn, type ToolResult, type TurnStop } from '../types.ts';

const STOPS: Record<string, TurnStop> = { tool_use: 'tool', end_turn: 'end', stop_sequence: 'end', refusal: 'refusal' };

export class AnthropicConversation implements Conversation {
  readonly #client: Anthropic;
  readonly #spec: ModelSpec;
  readonly #system: string;
  readonly #messages: Anthropic.MessageParam[];
  /** What last went wrong with the request in progress, while the SDK is trying it again by itself. */
  #trouble = '';

  constructor(spec: ModelSpec, system: string, prompt: string, client = new Anthropic({ maxRetries: 5 })) {
    this.#client = client.withOptions({ fetch: (url, init) => this.#watch(url, init) });
    this.#spec = spec;
    this.#system = system;
    this.#messages = [{ role: 'user', content: prompt }];
  }

  async #watch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
    try {
      const response = await fetch(url, init);
      this.#trouble = response.ok ? '' : `HTTP ${response.status}`;
      return response;
    } catch (error) {
      if (!init?.signal?.aborted) this.#trouble = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  async next(results: ToolResult[] | null, signal: AbortSignal): Promise<ModelTurn> {
    if (results) {
      this.#messages.push({
        role: 'user',
        content: results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content, is_error: r.isError })),
      });
    }
    // Model fallbacks are deliberately not enabled: a benchmark must report the
    // refusal, not another model's answer under this model's name.
    this.#trouble = '';
    const message = await this.#client.messages.stream({
      model: this.#spec.model,
      max_tokens: 64_000,
      system: this.#system,
      cache_control: { type: 'ephemeral' },
      ...(this.#spec.effort ? { output_config: { effort: this.#spec.effort } } : {}),
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      messages: this.#messages,
    }, { signal }).finalMessage().catch((error: unknown) => {
      // Without an earlier failure the model was only slow. After one, the time went on a provider in trouble.
      if (signal.aborted && this.#trouble) throw new ProviderError(`The time limit passed while trying again. ${this.#trouble}`);
      throw error;
    });
    // Thinking blocks must be sent back unchanged, so the whole content is kept.
    this.#messages.push({ role: 'assistant', content: message.content });
    return {
      text: message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n'),
      toolCalls: message.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input }] : [])),
      stop: STOPS[message.stop_reason ?? ''] ?? 'truncated',
      usage: {
        input: message.usage.input_tokens,
        output: message.usage.output_tokens,
        cacheRead: message.usage.cache_read_input_tokens ?? 0,
        cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
      },
      servedModel: message.model,
    };
  }
}
