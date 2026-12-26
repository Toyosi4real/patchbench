import test from 'node:test';
import assert from 'node:assert/strict';
import { CsvParser } from '../src/csv.mjs';

test('parses plain rows across chunks', () => {
  const parser = new CsvParser();
  assert.deepEqual(parser.push('a,b\nc,'), [['a', 'b']]);
  assert.deepEqual(parser.push('d\n'), [['c', 'd']]);
  assert.deepEqual(parser.end(), []);
});

test('keeps delimiters inside quotes', () => {
  const parser = new CsvParser();
  assert.deepEqual([...parser.push('"a,b",c'), ...parser.end()], [['a,b', 'c']]);
});
