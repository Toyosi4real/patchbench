import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { RwLock } from '../src/lock.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const track = (promise) => {
  const box = { status: 'waiting' };
  promise.then((value) => Object.assign(box, { status: 'granted', value }), (reason) => Object.assign(box, { status: 'rejected', reason }));
  return box;
};

test('grants readers in batches between writers', async () => {
  const lock = new RwLock();
  const holder = await lock.acquire('write');
  const [r1, r2, w, r3] = ['read', 'read', 'write', 'read'].map((m) => track(lock.acquire(m)));
  await tick();
  assert.deepEqual(lock.state, { readers: 0, writer: true, waiting: 4 });
  holder.release();
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 2 });
  await tick();
  assert.deepEqual([r1, r2, w, r3].map((b) => b.status), ['granted', 'granted', 'waiting', 'waiting']);
  r1.value.release();
  r2.value.release();
  assert.deepEqual(lock.state, { readers: 0, writer: true, waiting: 1 });
  await tick();
  w.value.release();
  await tick();
  assert.equal(r3.status, 'granted');
});

test('updates state before promises run', () => {
  const lock = new RwLock();
  lock.acquire('read');
  assert.deepEqual(lock.state, { readers: 1, writer: false, waiting: 0 });
  lock.acquire('write');
  assert.deepEqual(lock.state, { readers: 1, writer: false, waiting: 1 });
  assert.equal(lock.tryAcquire('read'), null);
});

test('tryAcquire never waits or overtakes', async () => {
  const lock = new RwLock();
  const reader = lock.tryAcquire('read');
  assert.equal(reader.mode, 'read');
  assert.equal(lock.tryAcquire('write'), null);
  const second = lock.tryAcquire('read');
  second.release();
  const upgrading = track(reader.upgrade());
  await tick();
  assert.equal(upgrading.status, 'granted');
  assert.equal(lock.tryAcquire('read'), null);
  reader.release();
  assert.equal(lock.tryAcquire('write').mode, 'write');
  assert.deepEqual(lock.state, { readers: 0, writer: true, waiting: 0 });
});

test('releasing twice does nothing', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  a.release();
  a.release();
  assert.equal(a.mode, 'released');
  assert.deepEqual(lock.state, { readers: 1, writer: false, waiting: 0 });
  b.release();
});

test('cancelling a waiting writer frees the readers behind it', async () => {
  const lock = new RwLock();
  await lock.acquire('read');
  const controller = new AbortController();
  const writer = track(lock.acquire('write', { signal: controller.signal }));
  const reader = track(lock.acquire('read'));
  controller.abort('enough');
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 0 });
  await tick();
  assert.deepEqual([writer.status, writer.reason, reader.status], ['rejected', 'enough', 'granted']);
});

test('an aborted signal is refused even when the lock is free', async () => {
  const lock = new RwLock();
  const box = track(lock.acquire('read', { signal: AbortSignal.abort('no') }));
  await tick();
  assert.equal(box.reason, 'no');
  assert.deepEqual(lock.state, { readers: 0, writer: false, waiting: 0 });
});

test('leaves no listeners behind', async () => {
  const lock = new RwLock();
  const { signal } = new AbortController();
  const count = () => getEventListeners(signal, 'abort').length;
  const first = await lock.acquire('write', { signal });
  assert.equal(count(), 0);
  const second = lock.acquire('read', { signal });
  first.release();
  const handle = await second;
  assert.equal(count(), 0);
  await handle.upgrade({ signal });
  handle.downgrade();
  const other = await lock.acquire('read');
  const waiting = track(handle.upgrade({ signal }));
  handle.release();
  await tick();
  assert.equal(waiting.reason.code, 'RELEASED');
  assert.equal(count(), 0);
  other.release();
});

test('an abort after the grant has no effect', async () => {
  const lock = new RwLock();
  const holder = await lock.acquire('write');
  const controller = new AbortController();
  const next = track(lock.acquire('write', { signal: controller.signal }));
  holder.release();
  controller.abort();
  await tick();
  assert.equal(next.status, 'granted');
  assert.deepEqual(lock.state, { readers: 0, writer: true, waiting: 0 });
});

test('an upgrade waits for readers and goes ahead of the queue', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  const writer = track(lock.acquire('write'));
  const upgrade = track(a.upgrade());
  await tick();
  assert.deepEqual([upgrade.status, a.mode], ['waiting', 'read']);
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 2 });
  b.release();
  assert.equal(a.mode, 'write');
  assert.deepEqual(lock.state, { readers: 0, writer: true, waiting: 1 });
  await tick();
  assert.deepEqual([upgrade.status, upgrade.value, writer.status], ['granted', undefined, 'waiting']);
  a.release();
  await tick();
  assert.equal(writer.status, 'granted');
});

test('a waiting upgrade holds back new readers', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  a.upgrade();
  assert.equal(lock.tryAcquire('read'), null);
  const late = track(lock.acquire('read'));
  await tick();
  assert.equal(late.status, 'waiting');
  b.release();
  a.downgrade();
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 0 });
});

test('conflicting upgrades fail and keep their read lock', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  const first = track(a.upgrade());
  const second = track(b.upgrade());
  const again = track(a.upgrade({ signal: AbortSignal.abort('late') }));
  await tick();
  assert.deepEqual([second.reason.code, again.reason.code, b.mode], ['UPGRADE_CONFLICT', 'UPGRADE_CONFLICT', 'read']);
  assert.equal(first.status, 'waiting');
  b.release();
  await tick();
  assert.equal(first.status, 'granted');
  const wrong = track(a.upgrade());
  a.release();
  const gone = track(a.upgrade());
  await tick();
  assert.deepEqual([wrong.reason.code, gone.reason.code], ['NOT_READER', 'NOT_READER']);
});

test('cancelling an upgrade lets waiting readers in', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  await lock.acquire('read');
  const controller = new AbortController();
  const upgrade = track(a.upgrade({ signal: controller.signal }));
  const reader = track(lock.acquire('read'));
  controller.abort('changed my mind');
  assert.deepEqual(lock.state, { readers: 3, writer: false, waiting: 0 });
  await tick();
  assert.deepEqual([upgrade.reason, a.mode, reader.status], ['changed my mind', 'read', 'granted']);
});

test('releasing an upgrading handle moves the queue on', async () => {
  const lock = new RwLock();
  const a = await lock.acquire('read');
  const b = await lock.acquire('read');
  const upgrade = track(a.upgrade());
  const reader = track(lock.acquire('read'));
  a.release();
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 0 });
  await tick();
  assert.deepEqual([upgrade.reason.code, reader.status], ['RELEASED', 'granted']);
  b.release();
});

test('downgrading admits waiting readers but not a writer', async () => {
  const lock = new RwLock();
  const w = await lock.acquire('write');
  const r = track(lock.acquire('read'));
  const w2 = track(lock.acquire('write'));
  w.downgrade();
  assert.equal(w.mode, 'read');
  assert.deepEqual(lock.state, { readers: 2, writer: false, waiting: 1 });
  await tick();
  assert.deepEqual([r.status, w2.status], ['granted', 'waiting']);
  assert.throws(() => w.downgrade(), Error);
  w.release();
  assert.throws(() => w.downgrade(), Error);
});

test('rejects unknown modes', async () => {
  const lock = new RwLock();
  await assert.rejects(lock.acquire('exclusive'), TypeError);
  await assert.rejects(lock.acquire(), TypeError);
  assert.deepEqual(lock.state, { readers: 0, writer: false, waiting: 0 });
});
