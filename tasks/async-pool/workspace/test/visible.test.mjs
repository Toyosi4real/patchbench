import test from 'node:test';
import assert from 'node:assert/strict';
import { mapLimit } from '../src/pool.mjs';

test('keeps results in input order', async () => {
  const results = await mapLimit([3, 1, 2], 2, async (n) => {
    await new Promise((resolve) => setTimeout(resolve, n * 3));
    return n * 10;
  });
  assert.deepEqual(results, [30, 10, 20]);
});

test('stops starting calls after a failure', async () => {
  const started = [];
  await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    started.push(n);
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (n === 1) throw new Error('boom');
  }), /boom/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(started.length <= 3, `started ${started.length}`);
});
