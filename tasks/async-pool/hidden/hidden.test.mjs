import test from 'node:test';
import assert from 'node:assert/strict';
import { mapLimit } from '../src/pool.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (promise) => promise.then((value) => ({ value }), (reason) => ({ reason }));

test('never exceeds the limit but does reach it', async () => {
  let active = 0;
  let peak = 0;
  await mapLimit(Array.from({ length: 12 }, (_, i) => i), 3, async () => {
    peak = Math.max(peak, ++active);
    await wait(2);
    active--;
  });
  assert.equal(peak, 3);
});

test('waits for running calls before rejecting', async () => {
  let slowDone = false;
  const outcome = await settle(mapLimit([0, 1], 2, async (n) => {
    if (n === 0) { await wait(2); throw new Error('first'); }
    await wait(25);
    slowDone = true;
  }));
  assert.equal(outcome.reason.message, 'first');
  assert.equal(slowDone, true);
});

test('reports the first failure by time', async () => {
  const outcome = await settle(mapLimit([20, 2], 2, async (ms) => { await wait(ms); throw new Error(`after ${ms}`); }));
  assert.equal(outcome.reason.message, 'after 2');
});

test('treats a rejection with undefined as a failure', async () => {
  let calls = 0;
  const outcome = await settle(mapLimit([1, 2, 3], 1, () => { calls++; return Promise.reject(undefined); }));
  assert.ok('reason' in outcome);
  assert.equal(calls, 1);
});

test('treats a synchronous throw as a failure', async () => {
  let calls = 0;
  const outcome = await settle(mapLimit([1, 2, 3], 1, () => { calls++; throw new Error('sync'); }));
  assert.equal(outcome.reason.message, 'sync');
  assert.equal(calls, 1);
});

test('does nothing when already aborted', async () => {
  let calls = 0;
  const outcome = await settle(mapLimit([1], 1, () => { calls++; }, { signal: AbortSignal.abort('stop') }));
  assert.equal(outcome.reason, 'stop');
  assert.equal(calls, 0);
});

test('abort stops new calls and waits for running ones', async () => {
  const controller = new AbortController();
  const events = [];
  const promise = settle(mapLimit([1, 2, 3, 4], 2, async (n) => {
    events.push(`start ${n}`);
    await wait(15);
    events.push(`end ${n}`);
  }, { signal: controller.signal }));
  await wait(3);
  controller.abort('cancelled');
  assert.equal((await promise).reason, 'cancelled');
  assert.deepEqual(events, ['start 1', 'start 2', 'end 1', 'end 2']);
});

test('ignores an abort after completion', async () => {
  const controller = new AbortController();
  assert.deepEqual(await mapLimit([1], 1, async (n) => n, { signal: controller.signal }), [1]);
  controller.abort();
});

test('reads the iterable lazily', async () => {
  let pulled = 0;
  function* endless() { for (;;) yield pulled++; }
  const outcome = await settle(mapLimit(endless(), 2, async (n) => {
    await wait(1);
    if (n === 4) throw new Error('enough');
  }));
  assert.equal(outcome.reason.message, 'enough');
  assert.ok(pulled <= 6, `pulled ${pulled}`);
});

test('reports a failing iterable after running calls settle', async () => {
  let done = false;
  function* broken() { yield 1; throw new Error('bad source'); }
  const outcome = await settle(mapLimit(broken(), 2, async () => { await wait(10); done = true; }));
  assert.equal(outcome.reason.message, 'bad source');
  assert.equal(done, true);
});

test('rejects bad limits and accepts empty input', async () => {
  for (const limit of [0, -1, 1.5, NaN, undefined]) {
    assert.ok((await settle(mapLimit([1], limit, async () => 1))).reason instanceof RangeError);
  }
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});
