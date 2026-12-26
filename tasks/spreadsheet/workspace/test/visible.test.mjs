import test from 'node:test';
import assert from 'node:assert/strict';
import { Sheet } from '../src/sheet.mjs';

const sheet = (cells) => {
  const s = new Sheet();
  for (const [name, input] of Object.entries(cells)) s.set(name, input);
  return s;
};

test('adds cells', () => {
  const s = sheet({ A1: 2, A2: 3, B1: '=A1 + A2', C1: 'note' });
  assert.equal(s.get('B1'), 5);
  assert.equal(s.get('C1'), 'note');
  assert.equal(s.get('Z9'), null);
  assert.equal(s.input('B1'), '=A1 + A2');
});

test('moves formulas when a row is inserted', () => {
  const s = sheet({ A1: 1, A2: 2, B1: '=SUM(A1:A2)*2' });
  s.insertRows(2, 1);
  assert.equal(s.input('B1'), '=SUM(A1:A3)*2');
  assert.equal(s.get('B1'), 6);
});
