const check = (start, end) => {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    throw new RangeError(`Invalid range: [${start}, ${end})`);
  }
};

export class IntervalSet {
  // Always sorted, with a gap between neighbours.
  #ranges = [];

  add(start, end) {
    check(start, end);
    if (start === end) return this;
    const before = this.#ranges.filter((range) => range[1] < start);
    const after = this.#ranges.filter((range) => range[0] > end);
    for (const [a, b] of this.#ranges.slice(before.length, this.#ranges.length - after.length)) {
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
    this.#ranges = [...before, [start, end], ...after];
    return this;
  }

  remove(start, end) {
    check(start, end);
    if (start === end) return this;
    this.#ranges = this.#ranges.flatMap(([a, b]) =>
      [[a, Math.min(b, start)], [Math.max(a, end), b]].filter(([from, to]) => from < to));
    return this;
  }

  contains(point) {
    return this.#ranges.some(([a, b]) => point >= a && point < b);
  }

  overlaps(start, end) {
    check(start, end);
    return start < end && this.#ranges.some(([a, b]) => start < b && end > a);
  }

  get total() {
    return this.#ranges.reduce((sum, [a, b]) => sum + b - a, 0);
  }

  toArray() {
    return this.#ranges.map((range) => [...range]);
  }
}
