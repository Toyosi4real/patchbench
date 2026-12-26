import test from 'node:test';
import assert from 'node:assert/strict';
import { RwLock } from '../src/lock.mjs';

test('lets readers share the lock', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  assert.equal(a.mode, 'read');
  a.release();
  b.release();
  assert.equal((await lock.acquire('write')).mode, 'write');
});

test('a waiting writer is not overtaken', async () => {
  const lock = new RwLock();
  const order = [];
  const first = await lock.acquire('read');
  const writer = lock.acquire('write').then((h) => { order.push('write'); h.release(); });
  const reader = lock.acquire('read').then((h) => { order.push('read'); h.release(); });
  await new Promise((resolve) => setTimeout(resolve, 5));
  first.release();
  await Promise.all([writer, reader]);
  assert.deepEqual(order, ['write', 'read']);
});
