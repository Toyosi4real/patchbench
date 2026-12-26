export class RwLock {
  #readers = 0;
  #writer = false;
  #waiting = [];

  async acquire(mode) {
    while (this.#writer || (mode === 'write' && this.#readers > 0)) {
      await new Promise((resolve) => this.#waiting.push(resolve));
    }
    if (mode === 'write') this.#writer = true;
    else this.#readers++;
    return {
      mode,
      release: () => {
        if (mode === 'write') this.#writer = false;
        else this.#readers--;
        for (const wake of this.#waiting.splice(0)) wake();
      },
    };
  }
}
