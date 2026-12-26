const failure = (code, message) => Object.assign(new Error(message), { code });

export class RwLock {
  #readers = 0;
  #writer = false;
  #queue = [];
  #upgrade = null; // the one waiting upgrade, if any

  get state() {
    return { readers: this.#readers, writer: this.#writer, waiting: this.#queue.length + (this.#upgrade ? 1 : 0) };
  }

  acquire(mode, { signal } = {}) {
    if (mode !== 'read' && mode !== 'write') return Promise.reject(new TypeError(`Unknown lock mode: ${mode}`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return this.#wait(signal, (request) => {
      this.#queue.push({ ...request, mode });
      return () => { this.#queue = this.#queue.filter((other) => other.id !== request.id); };
    });
  }

  tryAcquire(mode) {
    if (mode !== 'read' && mode !== 'write') throw new TypeError(`Unknown lock mode: ${mode}`);
    const free = !this.#writer && !this.#upgrade && this.#queue.length === 0;
    return free && (mode === 'read' || this.#readers === 0) ? this.#grant(mode) : null;
  }

  /** Register a request, then serve whatever can be served. `register` returns how to forget it. */
  #wait(signal, register) {
    return new Promise((resolve, reject) => {
      const detach = () => signal?.removeEventListener('abort', onAbort);
      const forget = register({
        id: Symbol('request'),
        resolve: (value) => { detach(); resolve(value); },
        reject: (reason) => { detach(); reject(reason); },
      });
      const onAbort = () => {
        forget();
        detach();
        reject(signal.reason);
        this.#serve();
      };
      signal?.addEventListener('abort', onAbort);
      this.#serve();
    });
  }

  /** The only place where waiting requests are granted. All state changes are synchronous. */
  #serve() {
    if (this.#writer) return;
    if (this.#upgrade) {
      if (this.#readers > 1) return;
      const { resolve, promote } = this.#upgrade;
      this.#upgrade = null;
      this.#readers = 0;
      this.#writer = true;
      promote();
      resolve();
      return;
    }
    while (this.#queue.length > 0 && !this.#writer) {
      if (this.#queue[0].mode === 'write' && this.#readers > 0) return;
      const { mode, resolve } = this.#queue.shift();
      resolve(this.#grant(mode));
    }
  }

  #grant(initialMode) {
    const lock = this;
    let mode = initialMode;
    if (mode === 'write') this.#writer = true;
    else this.#readers++;

    const handle = {
      get mode() { return mode; },

      release() {
        if (mode === 'released') return;
        if (lock.#upgrade?.handle === handle) {
          const { reject } = lock.#upgrade;
          lock.#upgrade = null;
          reject(failure('RELEASED', 'The handle was released while its upgrade was waiting'));
        }
        if (mode === 'write') lock.#writer = false;
        else lock.#readers--;
        mode = 'released';
        lock.#serve();
      },

      downgrade() {
        if (mode !== 'write') throw new Error('Only a write handle can be downgraded');
        mode = 'read';
        lock.#writer = false;
        lock.#readers = 1;
        lock.#serve();
      },

      upgrade({ signal } = {}) {
        if (mode !== 'read') return Promise.reject(failure('NOT_READER', 'Only a read handle can be upgraded'));
        if (lock.#upgrade) return Promise.reject(failure('UPGRADE_CONFLICT', 'Another upgrade is already waiting'));
        if (signal?.aborted) return Promise.reject(signal.reason);
        return lock.#wait(signal, (request) => {
          lock.#upgrade = { ...request, handle, promote: () => { mode = 'write'; } };
          return () => { lock.#upgrade = null; };
        });
      },
    };
    return handle;
  }
}
