export class Sheet {
  #cells = new Map();

  set(name, input) {
    if (input === '') this.#cells.delete(name);
    else this.#cells.set(name, input);
  }

  input(name) {
    return this.#cells.get(name) ?? null;
  }

  get(name) {
    const input = this.input(name);
    if (typeof input !== 'string' || !input.startsWith('=')) return input;
    // Only sums of cells so far, for example =A1+B2
    return input.slice(1).split('+').reduce((sum, part) => sum + (this.get(part.trim()) ?? 0), 0);
  }
}
