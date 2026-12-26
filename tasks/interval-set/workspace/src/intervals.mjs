export class IntervalSet {
  constructor() {
    this.ranges = [];
  }

  add(start, end) {
    const hit = this.ranges.find((range) => start < range[1] && end > range[0]);
    if (hit) {
      hit[0] = Math.min(hit[0], start);
      hit[1] = Math.max(hit[1], end);
    } else {
      this.ranges.push([start, end]);
    }
    return this;
  }

  remove(start, end) {
    this.ranges = this.ranges.filter((range) => range[0] < start || range[1] > end);
    return this;
  }

  contains(point) {
    return this.ranges.some((range) => point >= range[0] && point <= range[1]);
  }

  overlaps(start, end) {
    return this.ranges.some((range) => start <= range[1] && end >= range[0]);
  }

  get total() {
    return this.ranges.reduce((sum, range) => sum + range[1] - range[0], 0);
  }

  toArray() {
    return this.ranges;
  }
}
