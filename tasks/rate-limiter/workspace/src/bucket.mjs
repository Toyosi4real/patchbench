export class TokenBucket {
  constructor({ capacity, refillPerSec, now }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.tokens = capacity;
    this.updatedAt = now();
  }

  refill() {
    const elapsed = this.now() - this.updatedAt;
    this.tokens = Math.min(this.capacity, this.tokens + Math.floor((elapsed / 1000) * this.refillPerSec));
    this.updatedAt = this.now();
  }

  take() {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
