import test from 'node:test';
import assert from 'node:assert/strict';
import { planBuild } from '../src/planner.mjs';

test('orders a simple chain', () => {
  assert.deepEqual(planBuild({ app: ['lib'], lib: ['core'], core: [] }, ['app']), [['core'], ['lib'], ['app']]);
});

test('groups independent packages into one stage', () => {
  assert.deepEqual(planBuild({ app: ['b', 'a'], a: [], b: [] }, ['app']), [['a', 'b'], ['app']]);
});
