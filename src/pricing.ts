import type { Pricing, Usage } from './types.ts';

/** Cost of one request. `usage.input` must exclude cached tokens. */
export function requestCost(usage: Usage, pricing: Pricing | undefined): number | null {
  if (!pricing) return null;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const card = pricing.long && promptTokens > pricing.long.above ? pricing.long : pricing;
  return (
    usage.input * card.input +
    usage.output * card.output +
    usage.cacheRead * (card.cacheRead ?? card.input) +
    usage.cacheWrite * (card.cacheWrite ?? card.input)
  ) / 1e6;
}

/** Shared across all concurrent trials of a run. */
export class Budget {
  readonly limit: number;
  #spent = 0;
  constructor(limit: number, alreadySpent = 0) { this.limit = limit; this.#spent = alreadySpent; }
  get spent(): number { return this.#spent; }
  get remaining(): number { return Math.max(0, this.limit - this.#spent); }
  get exhausted(): boolean { return this.#spent >= this.limit; }
  add(usd: number | null): void { this.#spent += usd ?? 0; }
}
