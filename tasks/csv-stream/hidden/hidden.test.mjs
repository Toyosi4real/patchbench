import test from 'node:test';
import assert from 'node:assert/strict';
import { CsvParser } from '../src/csv.mjs';

const parse = (chunks, options) => {
  const parser = new CsvParser(options);
  const rows = chunks.flatMap((chunk) => parser.push(chunk));
  return [...rows, ...parser.end()];
};

const cases = [
  ['a,b\r\nc,d\r\n', [['a', 'b'], ['c', 'd']]],
  ['"x ""y"" z",2\n', [['x "y" z', '2']]],
  ['"line\r\nbreak",1\r\n3,4', [['line\r\nbreak', '1'], ['3', '4']]],
  ['""\n"",""\n""""', [[''], ['', ''], ['"']]],
  ['a\rb,c\r', [['a\rb', 'c\r']]],
  ['ab"c"d,e\n', [['ab"c"d', 'e']]],
  ['a,,\n,\n', [['a', '', ''], ['', '']]],
  ['a\r\r\nb', [['a\r'], ['b']]],
];

test('parses every case in one chunk', () => {
  for (const [text, rows] of cases) assert.deepEqual(parse([text]), rows, JSON.stringify(text));
});

test('gives the same rows for every two-way split', () => {
  for (const [text, rows] of cases) {
    for (let i = 0; i <= text.length; i++) {
      assert.deepEqual(parse([text.slice(0, i), text.slice(i)]), rows, `${JSON.stringify(text)} split at ${i}`);
    }
  }
});

test('gives the same rows one character at a time', () => {
  for (const [text, rows] of cases) assert.deepEqual(parse([...text]), rows, JSON.stringify(text));
});

test('handles empty input and empty lines', () => {
  assert.deepEqual(parse([]), []);
  assert.deepEqual(parse(['', '']), []);
  assert.deepEqual(parse(['\n']), [['']]);
  assert.deepEqual(parse(['a\n\nb']), [['a'], [''], ['b']]);
});

test('keeps a final empty field', () => {
  assert.deepEqual(parse(['a,']), [['a', '']]);
  assert.deepEqual(parse(['""']), [['']]);
});

test('rejects an unclosed quote at the end', () => {
  assert.throws(() => parse(['a,"b\n']), SyntaxError);
});

test('rejects text after a closing quote', () => {
  assert.throws(() => parse(['"a"b,c\n']), SyntaxError);
  assert.throws(() => parse(['"a"', 'b']), SyntaxError);
  assert.throws(() => parse(['"a"\r', 'b']), SyntaxError);
  assert.throws(() => parse(['"a"\r']), SyntaxError);
});

test('supports other delimiters', () => {
  assert.deepEqual(parse(['a;"b;c";d,e\n'], { delimiter: ';' }), [['a', 'b;c', 'd,e']]);
});

test('returns rows as soon as they are complete', () => {
  const parser = new CsvParser();
  assert.deepEqual(parser.push('a\nb\nc'), [['a'], ['b']]);
  assert.deepEqual(parser.end(), [['c']]);
});
