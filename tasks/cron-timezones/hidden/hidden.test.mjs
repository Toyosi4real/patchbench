import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRun } from '../src/cron.mjs';

const next = (expression, zone, after) => nextRun(expression, zone, new Date(after))?.toISOString() ?? null;

test('understands lists, ranges and steps', () => {
  assert.equal(next('*/20 * * * *', 'UTC', '2026-01-01T00:20:00Z'), '2026-01-01T00:40:00.000Z');
  assert.equal(next('5-59/20 * * * *', 'UTC', '2026-01-01T00:26:00Z'), '2026-01-01T00:45:00.000Z');
  assert.equal(next('0 8-10,17 * * *', 'UTC', '2026-01-01T10:00:00Z'), '2026-01-01T17:00:00.000Z');
  assert.equal(next('0  0   1-31/10 * *', 'UTC', '2026-01-21T00:00:00Z'), '2026-01-31T00:00:00.000Z');
  assert.equal(next('0 0 * * 5-7', 'UTC', '2026-01-03T00:00:00Z'), '2026-01-04T00:00:00.000Z');
  assert.equal(next('0 0 * * 7', 'UTC', '2026-01-01T00:00:00Z'), '2026-01-04T00:00:00.000Z');
});

test('is strictly after, ignoring seconds correctly', () => {
  assert.equal(next('* * * * *', 'UTC', '2026-01-01T00:00:00Z'), '2026-01-01T00:01:00.000Z');
  assert.equal(next('* * * * *', 'UTC', '2026-01-01T00:00:59.999Z'), '2026-01-01T00:01:00.000Z');
  assert.equal(next('0 0 * * *', 'UTC', '2025-12-31T23:59:59.999Z'), '2026-01-01T00:00:00.000Z');
});

test('combines day of month and day of week', () => {
  assert.equal(next('0 0 13 * 5', 'UTC', '2026-01-01T12:00:00Z'), '2026-01-02T00:00:00.000Z');
  assert.equal(next('0 0 13 * 5', 'UTC', '2026-01-09T12:00:00Z'), '2026-01-13T00:00:00.000Z');
  assert.equal(next('0 0 13 * *', 'UTC', '2026-01-01T12:00:00Z'), '2026-01-13T00:00:00.000Z');
  assert.equal(next('0 0 */10 * 1', 'UTC', '2026-01-01T12:00:00Z'), '2026-01-05T00:00:00.000Z');
  assert.equal(next('0 0 13 2 */7', 'UTC', '2026-01-01T12:00:00Z'), '2026-02-01T00:00:00.000Z');
});

test('skips local times that do not exist', () => {
  assert.equal(next('30 2 * * *', 'America/New_York', '2026-03-07T12:00:00Z'), '2026-03-09T06:30:00.000Z');
  assert.equal(next('*/30 * * * *', 'America/New_York', '2026-03-08T06:30:00Z'), '2026-03-08T07:00:00.000Z');
  assert.equal(next('30 2 8 3 *', 'America/New_York', '2026-01-01T00:00:00Z'), '2027-03-08T07:30:00.000Z');
});

test('runs repeated local times only once', () => {
  assert.equal(next('30 1 * * *', 'America/New_York', '2026-11-01T00:00:00Z'), '2026-11-01T05:30:00.000Z');
  assert.equal(next('30 1 * * *', 'America/New_York', '2026-11-01T05:30:00Z'), '2026-11-02T06:30:00.000Z');
  assert.equal(next('*/30 * * * *', 'America/New_York', '2026-11-01T05:30:00Z'), '2026-11-01T07:00:00.000Z');
  assert.equal(next('* * * * *', 'America/New_York', '2026-11-01T06:15:00Z'), '2026-11-01T07:00:00.000Z');
});

test('handles unusual clock changes', () => {
  // Lord Howe Island moves by 30 minutes.
  assert.equal(next('45 1 * * *', 'Australia/Lord_Howe', '2026-04-04T14:45:00Z'), '2026-04-05T15:15:00.000Z');
  assert.equal(next('15 2 * * *', 'Australia/Lord_Howe', '2026-10-03T00:00:00Z'), '2026-10-04T15:15:00.000Z');
  // Samoa had no 30 December 2011.
  assert.equal(next('0 12 30 12 *', 'Pacific/Apia', '2011-12-01T00:00:00Z'), '2012-12-29T22:00:00.000Z');
  assert.equal(next('0 0 * * *', 'Pacific/Apia', '2011-12-29T10:00:00Z'), '2011-12-30T10:00:00.000Z');
  // In Sao Paulo midnight itself was skipped, and the hour before midnight was repeated.
  assert.equal(next('0 0 * * *', 'America/Sao_Paulo', '2018-11-03T12:00:00Z'), '2018-11-05T02:00:00.000Z');
  assert.equal(next('30 23 * * *', 'America/Sao_Paulo', '2018-02-18T01:30:00Z'), '2018-02-19T02:30:00.000Z');
});

test('agrees with a minute-by-minute search near clock changes', () => {
  const MINUTE = 60000;
  const DAY = 1440 * MINUTE;
  const sets = (fields) => fields.map((f, i) => {
    const [low, high] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]][i];
    const [, step] = f.split('/');
    const out = new Set();
    for (let v = low; v <= high; v += Number(step ?? 1)) if (f.startsWith('*')) out.add(v);
    if (!f.startsWith('*')) for (const v of f.split(',')) out.add(Number(v));
    return out;
  });
  const cases = [
    ['Europe/London', '2026-03-29T01:00:00Z'], ['Europe/London', '2026-10-25T01:00:00Z'], ['America/Havana', '2026-11-01T05:00:00Z'], ['Australia/Lord_Howe', '2026-04-04T15:00:00Z'],
    ['America/St_Johns', '2026-03-08T05:30:00Z'], ['Pacific/Apia', '2011-12-30T10:00:00Z'], ['Asia/Kathmandu', '2026-06-01T00:00:00Z'],
  ];
  for (const [zone, change] of cases) {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    const base = Date.parse(change);
    const seen = new Set();
    const timeline = [];
    for (let t = base - 3 * DAY; t < base + 4 * DAY; t += MINUTE) {
      const p = Object.fromEntries(format.formatToParts(t).map((x) => [x.type, Number(x.value)]));
      const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
      if (!seen.has(local)) timeline.push([t, [p.minute, p.hour, p.day, p.month, new Date(local).getUTCDay()]]);
      seen.add(local);
    }
    for (const expression of ['*/7 * * * *', '0,30 0,1,2 * * *', '15 */3 * * *', '59 23 * * *', '0 0 * * *', '45 1,2 * * *']) {
      const allowed = sets(expression.split(' '));
      for (const offset of [-1500, -61, -1, 0, 1, 29, 45, 61, 600]) {
        const after = base + offset * MINUTE;
        const hit = timeline.find(([t, values]) => t > after && values.every((v, i) => allowed[i].has(v)));
        assert.equal(nextRun(expression, zone, new Date(after))?.getTime(), hit[0], `${expression} ${zone} after ${new Date(after).toISOString()}`);
      }
    }
  }
});

test('finds rare dates quickly and gives up on impossible ones', () => {
  const started = performance.now();
  assert.equal(next('0 0 29 2 *', 'Europe/Paris', '2024-03-01T00:00:00Z'), '2028-02-28T23:00:00.000Z');
  assert.equal(next('0 0 31 2 *', 'Europe/Paris', '2026-01-01T00:00:00Z'), null);
  assert.equal(next('59 23 31 12 *', 'Asia/Tokyo', '2026-12-31T14:59:00Z'), '2027-12-31T14:59:00.000Z');
  assert.ok(performance.now() - started < 3000, 'took too long');
});

test('rejects malformed expressions', () => {
  for (const e of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *', '* * * 0 *', '* * * * 8', '5-1 * * * *', '*/0 * * * *', '5/10 * * * *', 'a * * * *', '1, * * * *', ',1 * * * *', '1-2-3 * * * *', '*/ * * * *', '1.5 * * * *', '-1 * * * *', '*/5/2 * * * *', '1- * * * *']) {
    assert.throws(() => next(e, 'UTC', '2026-01-01T00:00:00Z'), SyntaxError, JSON.stringify(e));
  }
  assert.throws(() => next('* * * * *', 'Mars/Base', '2026-01-01T00:00:00Z'), RangeError);
});

test('does not change its argument', () => {
  const after = new Date('2026-01-01T00:00:30Z');
  nextRun('* * * * *', 'UTC', after);
  assert.equal(after.toISOString(), '2026-01-01T00:00:30.000Z');
});
