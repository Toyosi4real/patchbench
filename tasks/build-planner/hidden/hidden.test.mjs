import test from 'node:test';
import assert from 'node:assert/strict';
import { planBuild } from '../src/planner.mjs';
import { PlanError } from '../src/errors.mjs';

const failure = (graph, targets) => {
  try { planBuild(graph, targets); } catch (error) { return error; }
  throw new assert.AssertionError({ message: 'expected planBuild to throw' });
};

test('uses the earliest possible stage', () => {
  const graph = { app: ['ui', 'log'], ui: ['dom'], dom: ['core'], core: [], log: [], tool: ['log'] };
  assert.deepEqual(planBuild(graph, ['app', 'tool']), [['core', 'log'], ['dom', 'tool'], ['ui'], ['app']]);
});

test('includes only what is needed and only once', () => {
  const graph = { a: ['c', 'c'], b: ['c'], c: [], unused: ['a'] };
  assert.deepEqual(planBuild(graph, ['a', 'b', 'a']), [['c'], ['a', 'b']]);
  assert.deepEqual(planBuild(graph, []), []);
});

test('reports a cycle from its smallest member', () => {
  const error = failure({ app: ['z'], z: ['m'], m: ['b'], b: ['z'] }, ['app']);
  assert.ok(error instanceof PlanError);
  assert.equal(error.code, 'CYCLE');
  assert.deepEqual(error.cycle, ['b', 'z', 'm', 'b']);
});

test('reports a self dependency', () => {
  assert.deepEqual(failure({ a: ['a'] }, ['a']).cycle, ['a', 'a']);
});

test('ignores cycles that are not needed', () => {
  assert.deepEqual(planBuild({ a: [], x: ['y'], y: ['x'] }, ['a']), [['a']]);
});

test('reports unknown packages', () => {
  const missingDep = failure({ a: ['ghost'] }, ['a']);
  assert.equal(missingDep.code, 'UNKNOWN_PACKAGE');
  assert.equal(missingDep.name, 'ghost');
  assert.equal(failure({}, ['a']).name, 'a');
});

test('does not mistake inherited properties for packages', () => {
  const error = failure({ a: ['constructor'] }, ['a']);
  assert.equal(error.code, 'UNKNOWN_PACKAGE');
  assert.equal(error.name, 'constructor');
  assert.equal(failure({}, ['toString']).code, 'UNKNOWN_PACKAGE');
});

test('prefers unknown packages over cycles', () => {
  assert.equal(failure({ a: ['b', 'c'], b: ['a'], c: ['ghost'] }, ['a']).code, 'UNKNOWN_PACKAGE');
});

test('handles very deep chains', () => {
  const graph = { n0: [] };
  for (let i = 1; i < 100000; i++) graph[`n${i}`] = [`n${i - 1}`];
  assert.equal(planBuild(graph, ['n99999']).length, 100000);
  graph.n0 = ['n99999'];
  assert.equal(failure(graph, ['n99999']).cycle.length, 100001);
});

test('does not modify the graph', () => {
  const graph = { a: ['c', 'b'], b: [], c: [] };
  planBuild(graph, ['a']);
  assert.deepEqual(graph, { a: ['c', 'b'], b: [], c: [] });
});
