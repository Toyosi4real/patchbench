import test from 'node:test';
import assert from 'node:assert/strict';
import { TtlLru } from '../src/cache.mjs';

test('stores and returns values', () => {
  const cache = new TtlLru({ capacity: 2, ttlMs: 100, now: () => 0 });
  cache.set('a', 1);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('missing'), undefined);
});

test('reading a key protects it from eviction', () => {
  const cache = new TtlLru({ capacity: 2, ttlMs: 100, now: () => 0 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a');
  cache.set('c', 3);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), undefined);
});
