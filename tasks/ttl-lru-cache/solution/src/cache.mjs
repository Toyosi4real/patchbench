export class TtlLru {
  // Insertion order is recency order: the first key is the least recently used.
  #entries = new Map();

  constructor({ capacity, ttlMs, now = Date.now }) {
    this.capacity = capacity;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  #purge() {
    const now = this.now();
    for (const [key, entry] of this.#entries) {
      if (now >= entry.expiresAt) this.#entries.delete(key);
    }
  }

  #live(key) {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (this.now() < entry.expiresAt) return entry;
    this.#entries.delete(key);
    return undefined;
  }

  get size() {
    this.#purge();
    return this.#entries.size;
  }

  has(key) {
    return this.#live(key) !== undefined;
  }

  get(key) {
    const entry = this.#live(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    this.#entries.delete(key);
    if (this.#entries.size >= this.capacity) this.#purge();
    if (this.#entries.size >= this.capacity) this.#entries.delete(this.#entries.keys().next().value);
    this.#entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  delete(key) {
    const live = this.#live(key) !== undefined;
    this.#entries.delete(key);
    return live;
  }
}
