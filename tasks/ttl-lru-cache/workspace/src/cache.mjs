export class TtlLru {
  #entries = new Map();

  constructor({ capacity, ttlMs, now = Date.now }) {
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  get size() {
    return this.#entries.size;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  get(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (this.now() > entry.storedAt + this.ttlMs) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value) {
    if (this.#entries.size >= this.capacity) {
      this.#entries.delete(this.#entries.keys().next().value);
    }
    this.#entries.set(key, { value, storedAt: this.now() });
  }

  delete(key) {
    return this.#entries.delete(key);
  }
}
