import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRun } from '../src/cron.mjs';

const next = (expression, zone, after) => nextRun(expression, zone, new Date(after))?.toISOString() ?? null;

test('finds a simple daily run in UTC', () => {
  assert.equal(next('30 9 * * *', 'UTC', '2026-03-01T09:30:00Z'), '2026-03-02T09:30:00.000Z');
});

test('uses local time', () => {
  assert.equal(next('0 9 * * *', 'America/New_York', '2026-01-15T00:00:00Z'), '2026-01-15T14:00:00.000Z');
});
