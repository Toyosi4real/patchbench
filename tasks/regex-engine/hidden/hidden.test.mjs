import test from 'node:test';
import assert from 'node:assert/strict';
import { match } from '../src/regex.mjs';

const native = (pattern, text) => {
  const found = new RegExp(pattern).exec(text);
  return found && { index: found.index, groups: [...found] };
};
const same = (pattern, text) => assert.deepEqual(match(pattern, text), native(pattern, text), `/${pattern}/ on ${JSON.stringify(text)}`);

test('handles literals, classes and escapes', () => {
  for (const [p, t] of [
    ['a.c', 'a\nc abc'], ['[a-c]+', 'xxabcd'], ['[^a-c]+', 'abxyc'], ['[\\d_]+', 'a1_2b'], ['\\s\\w', 'ab\tc'], ['\\.\\*\\\\', 'x.*\\'],
    ['[a\\]b]+', 'x]ab'], ['[-a]+', 'b-a-'], ['[a-]+', 'b-a-'], ['a]}', 'xa]}'], ['\\n\\t', 'a\n\t'], ['[.*]+', 'a.*'], ['\\/\\-', '/-'], ['[\\^x]', '^'], ['', 'abc'], ['.', '\r\nx'],
  ]) same(p, t);
});

test('prefers the first alternative and respects greed', () => {
  for (const [p, t] of [['a|ab', 'ab'], ['(a|ab)(c|bcd)(d*)', 'abcd'], ['a+?', 'aaa'], ['<.*>', '<a><b>'], ['<.*?>', '<a><b>'], ['a??b', 'ab'], ['(a*?)(a*)', 'aaa'], ['a{2,3}?', 'aaaa'], ['a{2,}', 'aaaa'], ['a{0}b', 'ab'], ['(|a)b', 'ab'], ['(a|)+', 'aab']]) same(p, t);
});

test('anchors only at the ends of the text', () => {
  for (const [p, t] of [['^a$', 'b\na'], ['a$', 'a\n'], ['(^a|b)+', 'aab'], ['x*$', 'axxbx'], ['^$', ''], ['(?:^|,)b', 'a,b']]) same(p, t);
});

test('clears inner groups on each repetition', () => {
  for (const [p, t] of [['(?:(a)|(b))+', 'ab'], ['(?:(a)|b)*', 'ab'], ['((a)|(b))*', 'aba'], ['(z)((a+)?(b+)?(c))*', 'zaacbbbcac'], ['(?:(a)|b){2}', 'ab'], ['(?:(a)|b){1,3}?c', 'abbc']]) same(p, t);
});

test('treats empty repetitions like JavaScript', () => {
  for (const [p, t] of [['(a*)*', 'b'], ['(a*)+', 'b'], ['(a*)?', 'b'], ['(a*){2}', 'b'], ['(a*){0,3}', 'aab'], ['(?:a*?)*b', 'aab'], ['(a?)*?b', 'aab'], ['(()|a)+?b', 'ab'], ['(?:(a?)|b)*', 'ab'], ['((a*)*)*', 'aab'], ['(a?){3}', 'a'], ['(a*?){2,}b', 'aab'], ['(^)?', 'a']]) same(p, t);
});

test('agrees with RegExp on thousands of random patterns', () => {
  let seed = 2024;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (xs) => xs[next(xs.length)];
  const atom = (depth) => {
    const kind = next(depth > 0 ? 10 : 5);
    if (kind < 3) return pick(['a', 'b', 'c']);
    if (kind === 3) return pick(['.', '[ab]', '[^a]']);
    if (kind === 4) return pick(['a', 'b', '()']);
    return `${pick(['(', '(', '(?:'])}${alternatives(depth - 1)})`;
  };
  const sequence = (depth) => Array.from({ length: next(4) }, () => {
    if (next(14) === 0) return pick(['^', '$']);
    return atom(depth) + (next(2) ? pick(['*', '+', '?', '*?', '+?', '??', '{2}', '{0,2}', '{1,2}?', '{1,}', '{0}']) : '');
  }).join('');
  const alternatives = (depth) => Array.from({ length: 1 + (next(3) === 0 ? 1 + next(2) : 0) }, () => sequence(depth)).join('|');
  for (let i = 0; i < 6000; i++) {
    const pattern = alternatives(3);
    for (let j = 0; j < 3; j++) same(pattern, Array.from({ length: next(8) }, () => pick(['a', 'b', 'c'])).join(''));
  }
});

test('rejects invalid patterns', () => {
  for (const p of ['(', ')', 'a)', '(a', '[a', '[b-a]', '*', '+a', '|*', '(*)', 'a**', 'a+*', 'a{2}{3}', '^*', '$+', '{', 'a{', 'a{x}', 'a{,3}', 'a{3,2}', '\\', 'a\\', '\\q', '\\1', '(?=a)', '(?<n>a)', '(?', 'a???']) {
    assert.throws(() => match(p, 'a'), SyntaxError, p);
  }
});

test('stays fast on patterns that make backtracking explode', () => {
  const text = 'a'.repeat(20000);
  for (const pattern of ['(a+)+b', '(a|a)*b', '(a*)*b', '(a|aa)+b', '(?:a?){12}b', '(a+a+)+b', '((a*)*)*b']) {
    const started = performance.now();
    assert.equal(match(pattern, text), null);
    assert.ok(performance.now() - started < 3000, `${pattern} took ${Math.round(performance.now() - started)} ms`);
  }
});

test('stays fast when every position could start a match', () => {
  const started = performance.now();
  assert.equal(match('a*b', 'a'.repeat(20000)), null);
  assert.equal(match('a.*c', 'a'.repeat(20000)), null);
  assert.ok(performance.now() - started < 3000, 'took too long');
});

test('matches very long repetitions', () => {
  const text = 'ab'.repeat(10000);
  assert.deepEqual(match('^(?:(a)|(b))*$', text), { index: 0, groups: [text, undefined, 'b'] });
  assert.equal(match('a{1000}', 'a'.repeat(1500)).groups[0].length, 1000);
});
