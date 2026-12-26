import { TokenBucket } from './bucket.mjs';

export class RateLimiter {
  #buckets = new Map();
  #options;

  constructor({ capacity, refillPerSec, now = Date.now }) {
    this.#options = { capacity, refillPerSec, now };
  }

  tryAcquire(key) {
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(this.#options);
      this.#buckets.set(key, bucket);
    }
    return { allowed: bucket.take() };
  }
}
