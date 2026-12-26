import test from 'node:test';
import assert from 'node:assert/strict';
import { TtlLru } from '../src/cache.mjs';

const make = (capacity = 2, ttlMs = 100) => {
  const clock = { t: 0 };
  return { clock, cache: new TtlLru({ capacity, ttlMs, now: () => clock.t }) };
};

test('expires exactly at the deadline', () => {
  const { clock, cache } = make();
  cache.set('a', 1);
  clock.t = 99;
  assert.equal(cache.get('a'), 1);
  clock.t = 100;
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.has('a'), false);
});

test('reading does not extend the lifetime', () => {
  const { clock, cache } = make();
  cache.set('a', 1);
  clock.t = 60;
  cache.get('a');
  clock.t = 110;
  assert.equal(cache.get('a'), undefined);
});

test('overwriting a key when full evicts nothing', () => {
  const { cache } = make();
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('b', 3);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), 3);
});

test('overwriting refreshes recency and lifetime', () => {
  const { clock, cache } = make();
  cache.set('a', 1);
  cache.set('b', 2);
  clock.t = 50;
  cache.set('a', 10);
  cache.set('c', 3);
  assert.equal(cache.has('b'), false);
  clock.t = 120;
  assert.equal(cache.get('a'), 10);
});

test('expired entries are dropped before live ones', () => {
  const { clock, cache } = make();
  cache.set('old', 1);
  clock.t = 50;
  cache.set('live', 2);
  cache.get('old');
  clock.t = 100;
  cache.set('new', 3);
  assert.equal(cache.get('live'), 2);
  assert.equal(cache.get('new'), 3);
});

test('size counts only live entries', () => {
  const { clock, cache } = make(3);
  cache.set('a', 1);
  clock.t = 50;
  cache.set('b', 2);
  assert.equal(cache.size, 2);
  clock.t = 100;
  assert.equal(cache.size, 1);
});

test('has ignores recency and accepts stored undefined', () => {
  const { cache } = make();
  cache.set('a', undefined);
  cache.set('b', 2);
  assert.equal(cache.has('a'), true);
  cache.set('c', 3);
  assert.equal(cache.has('a'), false);
  assert.equal(cache.has('b'), true);
});

test('delete reports only live removals', () => {
  const { clock, cache } = make();
  cache.set('a', 1);
  cache.set('b', 1);
  assert.equal(cache.delete('a'), true);
  assert.equal(cache.delete('a'), false);
  clock.t = 100;
  assert.equal(cache.delete('b'), false);
});
