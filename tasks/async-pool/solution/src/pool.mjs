export async function mapLimit(items, limit, fn, { signal } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  const iterator = items[Symbol.iterator]();
  const results = [];
  let failure = null; // boxed, because the reason itself may be undefined
  let nextIndex = 0;
  let exhausted = false;

  const fail = (reason) => { failure ??= { reason }; };
  const onAbort = () => fail(signal.reason);
  if (signal?.aborted) throw signal.reason;
  signal?.addEventListener('abort', onAbort, { once: true });

  // Workers never reject, so Promise.all waits for every running call.
  const worker = async () => {
    while (!failure && !exhausted) {
      try {
        const { done, value } = iterator.next();
        if (done) {
          exhausted = true;
          return;
        }
        const index = nextIndex++;
        results[index] = await fn(value, index);
      } catch (reason) {
        fail(reason);
      }
    }
  };

  try {
    const workers = [];
    while (workers.length < limit && !failure && !exhausted) workers.push(worker());
    await Promise.all(workers);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (failure) throw failure.reason;
  return results;
}
