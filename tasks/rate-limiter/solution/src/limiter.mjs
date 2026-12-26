import { TokenBucket } from './bucket.mjs';

export class RateLimiter {
  #buckets = new Map();
  #options;

  constructor({ capacity, refillPerSec, now = Date.now }) {
    this.#options = { capacity, refillPerSec, now };
  }

  get size() {
    return this.#buckets.size;
  }

  tryAcquire(key, cost = 1) {
    if (!Number.isFinite(cost) || cost <= 0) throw new RangeError('cost must be a positive finite number');
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.#options);
      this.#buckets.set(key, bucket);
    }
    return bucket.take(cost);
  }

  sweep() {
    let forgotten = 0;
    for (const [key, bucket] of this.#buckets) {
      if (bucket.isFull) {
        this.#buckets.delete(key);
        forgotten++;
      }
    }
    return forgotten;
  }
}
