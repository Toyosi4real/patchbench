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

  #held = 0;
  #holders = 0;
  /**
   * For an agent that spends by itself and only reports the cost at the end. It is handed an
   * allowance it must stay within: an equal share of what nobody else holds, among the trials
   * that can still start alongside it. Together the allowances never exceed what is left.
   */
  hold(concurrency: number): number {
    const allowance = Math.max(0, this.limit - this.#spent - this.#held) / Math.max(1, concurrency - this.#holders);
    this.#held += allowance;
    this.#holders++;
    return allowance;
  }
  /** Gives back an allowance and records what was really spent. */
  settle(allowance: number, usd: number | null): void {
    this.#held = Math.max(0, this.#held - allowance);
    this.#holders = Math.max(0, this.#holders - 1);
    this.add(usd);
  }
}
