// Adding many small refills accumulates floating point error of this order.
const EPSILON = 1e-9;

export class TokenBucket {
  constructor({ capacity, refillPerSec, now }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.tokens = capacity;
    this.updatedAt = now();
  }

  refill() {
    const now = this.now();
    const elapsed = Math.max(0, now - this.updatedAt);
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 1000) * this.refillPerSec);
    this.updatedAt = now;
  }

  get isFull() {
    this.refill();
    return this.tokens >= this.capacity - EPSILON;
  }

  take(cost = 1) {
    this.refill();
    const allowed = this.tokens >= cost - EPSILON;
    if (allowed) this.tokens = Math.max(0, this.tokens - cost);
    return { allowed, remaining: Math.floor(this.tokens + EPSILON), retryAfterMs: allowed ? 0 : this.#waitFor(cost) };
  }

  #waitFor(cost) {
    if (cost > this.capacity) return Infinity;
    return Math.max(1, Math.ceil(((cost - this.tokens) / this.refillPerSec) * 1000 - EPSILON));
  }
}
