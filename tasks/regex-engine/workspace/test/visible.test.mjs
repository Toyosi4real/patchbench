import test from 'node:test';
import assert from 'node:assert/strict';
import { match } from '../src/regex.mjs';

test('finds a match with its groups', () => {
  assert.deepEqual(match('(\\w+)@(\\w+)', 'to: ann@example now'), { index: 4, groups: ['ann@example', 'ann', 'example'] });
  assert.equal(match('^b', 'ab'), null);
});

test('is not stalled by a nested quantifier', () => {
  const started = performance.now();
  assert.equal(match('^(a+)+$', 'a'.repeat(24) + 'b'), null);
  assert.ok(performance.now() - started < 50, 'took too long');
});
