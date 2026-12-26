import test from 'node:test';
import assert from 'node:assert/strict';
import { Sheet } from '../src/sheet.mjs';

const sheet = (cells) => {
  const s = new Sheet();
  for (const [name, input] of Object.entries(cells)) s.set(name, input);
  return s;
};
const evaluate = (formula, cells = {}) => sheet({ ...cells, Z1: formula }).get('Z1');

test('follows precedence and grouping', () => {
  for (const [f, v] of [
    ['=2+3*4', 14], ['=(2+3)*4', 20], ['=10-4-3', 3], ['=24/4/2', 3], ['=-2+5', 3], ['=2*-3', -6], ['=--2', 2], ['=1+1=2', true], ['=1+2<>3', false], ['=2>=2', true], ['=1<=0', false],
    ['=1+1&"x"', '2x'], ['="a"&1.5&(1=1)', 'a1.5TRUE'], ['= 0.5 * 4 ', 2], ['="say ""hi"""', 'say "hi"'], ['=IF(1<2,"y","n")', 'y'], ['=-(1+2)*2', -6],
  ]) assert.equal(evaluate(f), v, f);
});

test('rejects malformed formulas and keeps the old cell', () => {
  const s = sheet({ A1: 7 });
  for (const f of ['=', '=1+', '=(1', '=1)', '=1<2<3', '=A1:A2', '=IF(1,2)', '=IF(1,2,3,4)', '=SUM()', '=SUM(A2:A1)', '=SUM(B1:A2)', '=IF(A1:A2,1,2)', '=NOPE(1)', '="open', '=1 2', '=a1', '=A0', '=SUM(A1:A2+1)', '=ABC1', '=1..2', '=SUM(1,)', '=+1']) {
    assert.throws(() => s.set('A1', f), SyntaxError, f);
  }
  assert.equal(s.get('A1'), 7);
  assert.equal(s.input('A1'), 7);
});

test('handles empty cells, texts and booleans', () => {
  const cells = { A1: 'txt', A2: '=1=1', A3: 5 };
  for (const [f, v] of [
    ['=B1', 0], ['=B1+1', 1], ['=B1&"x"', 'x'], ['=B1=0', true], ['=A1', 'txt'], ['=A1+1', '#VALUE!'], ['=A2+1', '#VALUE!'], ['=A1="txt"', '#VALUE!'], ['=-A1', '#VALUE!'],
    ['=IF(A1,1,2)', '#VALUE!'], ['=IF(A2,1,2)', 1], ['=IF(B1,1,2)', 2], ['=IF(A3,B1,2)', 0], ['=A2&""', 'TRUE'], ['=IF(1,B1,2)&"x"', 'x'],
  ]) assert.equal(evaluate(f, cells), v, f);
});

test('aggregates ranges and single values', () => {
  const cells = { A1: 4, A2: 'txt', A3: '=1=1', B1: -2, B3: 10 };
  for (const [f, v] of [
    ['=SUM(A1:B3)', 12], ['=COUNT(A1:B3)', 3], ['=MIN(A1:B3)', -2], ['=MAX(A1:B3,99)', 99], ['=SUM(A1:B1, 3, B3)', 15], ['=MAX(C1:C5)', 0], ['=MIN(C1:C5)', 0], ['=COUNT(C1:C5)', 0],
    ['=SUM(A2)', '#VALUE!'], ['=COUNT(A2)', '#VALUE!'], ['=COUNT(C1,5)', 2], ['=SUM(A3,1)', '#VALUE!'], ['=MIN(C1,5)', 0], ['=MIN(3,5)', 3], ['=MAX(B1:B1)', -2], ['=SUM($A$1:B$1)', 2],
  ]) assert.equal(evaluate(f, cells), v, f);
});

test('passes errors on in reading order', () => {
  const cells = { A1: '=1/0', A2: '="x"+1', B1: '=#REF!', B2: 1 };
  for (const [f, v] of [
    ['=A1+A2', '#DIV/0!'], ['=A2+A1', '#VALUE!'], ['="t"+A1', '#VALUE!'], ['=1+A1', '#DIV/0!'], ['=SUM(A1:B2)', '#DIV/0!'], ['=SUM(A2:B2,A1)', '#VALUE!'], ['=COUNT(B1:B2)', '#REF!'], ['="a"&B1', '#REF!'],
    ['=IF(B2,2,A1)', 2], ['=IF(B1,A1,A2)', '#REF!'], ['=-A1', '#DIV/0!'], ['=A1=A1', '#DIV/0!'], ['=SUM("t",A1)', '#VALUE!'], ['=SUM(A1,"t")', '#DIV/0!'], ['=0/0', '#DIV/0!'],
  ]) assert.equal(evaluate(f, cells), v, f);
  assert.equal(evaluate('=SUM(A1:B2)', { B1: '=1/0', A2: '=#REF!' }), '#DIV/0!');
});

test('marks exactly the cells in a cycle', () => {
  const s = sheet({ A1: '=B1', B1: '=A1', C1: '=B1+1', D1: '=1/0+B1', E1: '=IF(1,5,A1)', F1: '=F1', G1: '=IF(1,2,G1)', H1: '=SUM(H1:H3)' });
  assert.deepEqual(['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'H1'].map((n) => s.get(n)), ['#CYCLE!', '#CYCLE!', '#CYCLE!', '#DIV/0!', 5, '#CYCLE!', '#CYCLE!', '#CYCLE!']);
  s.set('B1', 3);
  assert.deepEqual(['A1', 'C1', 'E1'].map((n) => s.get(n)), [3, 4, 5]);
});

test('a cell between two cycles is not in a cycle', () => {
  const s = sheet({ A1: '=A2', A2: '=A1+B1', B1: '=IF(1,7,C1)', C1: '=C2', C2: '=C1' });
  assert.deepEqual(['A1', 'A2', 'B1', 'C1'].map((n) => s.get(n)), ['#CYCLE!', '#CYCLE!', 7, '#CYCLE!']);
});

test('updates after every change', () => {
  const s = sheet({ A1: 1, B1: '=A1*2', C1: '=B1+A1' });
  assert.equal(s.get('C1'), 3);
  s.set('A1', 5);
  assert.equal(s.get('C1'), 15);
  s.set('A1', '');
  assert.equal(s.get('C1'), 0);
  assert.equal(s.input('A1'), null);
});

test('inserting rows moves cells and references', () => {
  const s = sheet({ A1: 1, A2: 2, A3: 3, B3: '= $A$1 + A$3+$A2', C1: '=SUM(A2:A3)', D1: '=SUM(A1:A2)', E1: '=SUM(A1:A1)' });
  s.insertRows(2, 2);
  assert.equal(s.get('A2'), null);
  assert.equal(s.get('A5'), 3);
  assert.equal(s.input('B3'), null);
  assert.equal(s.input('B5'), '= $A$1 + A$5+$A4');
  assert.equal(s.get('B5'), 6);
  assert.equal(s.input('C1'), '=SUM(A4:A5)');
  assert.equal(s.input('D1'), '=SUM(A1:A4)');
  assert.equal(s.input('E1'), '=SUM(A1:A1)');
  s.insertRows(1, 1);
  assert.equal(s.input('E2'), '=SUM(A2:A2)');
});

test('deleting rows shrinks ranges and breaks lost references', () => {
  const s = sheet({ A1: 1, A2: 2, A3: 3, A4: 4, A5: 5, B1: '=SUM($A$2:A4)', C1: '=A3 + A5', D1: '=SUM(A2:A3)+1', E1: '=SUM(A3:A5)', F5: '=A1' });
  s.deleteRows(2, 2);
  assert.equal(s.input('B1'), '=SUM($A$2:A2)');
  assert.equal(s.get('B1'), 4);
  assert.equal(s.input('C1'), '=#REF! + A3');
  assert.equal(s.get('C1'), '#REF!');
  assert.equal(s.input('D1'), '=SUM(#REF!)+1');
  assert.equal(s.get('D1'), '#REF!');
  assert.equal(s.input('E1'), '=SUM(A2:A3)');
  assert.equal(s.get('E1'), 9);
  assert.equal(s.input('F3'), '=A1');
  s.insertRows(1, 1);
  assert.equal(s.input('C2'), '=#REF! + A4');
});

test('deleting the end of a range keeps its start', () => {
  const s = sheet({ A1: 1, A2: 2, A3: 3, A4: 4, B1: '=SUM(A1:A3)', C1: '=SUM($A1:$A$4)' });
  s.deleteRows(3, 5);
  assert.equal(s.input('B1'), '=SUM(A1:A2)');
  assert.equal(s.input('C1'), '=SUM($A1:$A$2)');
  assert.equal(s.get('C1'), 3);
});

test('leaves texts alone when rows change', () => {
  const s = sheet({ A2: 5, B1: '="A2 ""A2"" "&A2', C1: 'A2', D2: 'A2:A3' });
  s.insertRows(1, 1);
  assert.equal(s.input('B2'), '="A2 ""A2"" "&A3');
  assert.equal(s.get('B2'), 'A2 "A2" 5');
  assert.equal(s.input('C2'), 'A2');
  assert.equal(s.input('D3'), 'A2:A3');
});

test('handles very long chains', () => {
  const s = new Sheet();
  s.set('A1', 1);
  for (let i = 2; i <= 20000; i++) s.set(`A${i}`, `=A${i - 1}+1`);
  assert.equal(s.get('A20000'), 20000);
  s.set('A1', 2);
  assert.equal(s.get('A20000'), 20001);
  s.insertRows(10000, 1);
  assert.equal(s.get('A20001'), 20001);
  s.set('A1', '=A20001');
  assert.equal(s.get('A5'), '#CYCLE!');
});
