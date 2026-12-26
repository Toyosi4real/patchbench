import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch, PatchError } from '../src/patch.mjs';

const failsAt = (index, document, operations) => {
  assert.throws(() => applyPatch(document, operations), (error) => {
    assert.ok(error instanceof PatchError, `expected PatchError, got ${error}`);
    assert.equal(error.index, index);
    return true;
  });
};

test('removes from arrays and appends with a dash', () => {
  assert.deepEqual(applyPatch([1, 2, 3], [{ op: 'remove', path: '/1' }, { op: 'add', path: '/-', value: 4 }]), [1, 3, 4]);
  assert.deepEqual(applyPatch([1], [{ op: 'add', path: '/1', value: 2 }]), [1, 2]);
});

test('moves and copies values', () => {
  assert.deepEqual(applyPatch({ a: { x: 1 }, b: {} }, [{ op: 'move', from: '/a/x', path: '/b/y' }]), { a: {}, b: { y: 1 } });
  assert.deepEqual(applyPatch([1, 2, 3], [{ op: 'move', from: '/0', path: '/2' }]), [2, 3, 1]);
  const copied = applyPatch({ a: { x: 1 } }, [{ op: 'copy', from: '/a', path: '/b' }, { op: 'replace', path: '/b/x', value: 2 }]);
  assert.deepEqual(copied, { a: { x: 1 }, b: { x: 2 } });
  assert.deepEqual(applyPatch({ a: 1 }, [{ op: 'move', from: '/a', path: '/a' }]), { a: 1 });
});

test('decodes escaped pointers in the right order', () => {
  assert.deepEqual(applyPatch({ 'a/b': 1, 'm~n': 2, '~1': 3 }, [
    { op: 'replace', path: '/a~1b', value: 10 },
    { op: 'replace', path: '/m~0n', value: 20 },
    { op: 'replace', path: '/~01', value: 30 },
  ]), { 'a/b': 10, 'm~n': 20, '~1': 30 });
  assert.deepEqual(applyPatch({ '': 1 }, [{ op: 'replace', path: '/', value: 2 }]), { '': 2 });
});

test('works on the whole document', () => {
  assert.deepEqual(applyPatch({ a: 1 }, [{ op: 'replace', path: '', value: [1] }, { op: 'add', path: '/-', value: 2 }]), [1, 2]);
  assert.equal(applyPatch({ a: 1 }, [{ op: 'remove', path: '' }]), null);
  assert.deepEqual(applyPatch({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '' }]), { b: 1 });
});

test('never modifies or shares its inputs', () => {
  const document = { a: [1], keep: { x: 1 } };
  const value = { y: 1 };
  const operations = [{ op: 'add', path: '/b', value }, { op: 'add', path: '/b/z', value: 2 }, { op: 'remove', path: '/a/0' }];
  const result = applyPatch(document, operations);
  assert.deepEqual(document, { a: [1], keep: { x: 1 } });
  assert.deepEqual(value, { y: 1 });
  result.keep.x = 99;
  assert.equal(document.keep.x, 1);
  failsAt(1, document, [{ op: 'remove', path: '/a' }, { op: 'remove', path: '/nope' }]);
  assert.deepEqual(document, { a: [1], keep: { x: 1 } });
});

test('compares with JSON equality', () => {
  const document = { o: { a: 1, b: [1, 2] }, n: null };
  applyPatch(document, [{ op: 'test', path: '/o', value: { b: [1, 2], a: 1 } }, { op: 'test', path: '/n', value: null }]);
  failsAt(0, document, [{ op: 'test', path: '/o/b', value: [2, 1] }]);
  failsAt(0, document, [{ op: 'test', path: '/o/a', value: '1' }]);
  failsAt(0, document, [{ op: 'test', path: '/n', value: {} }]);
  failsAt(0, { a: [] }, [{ op: 'test', path: '/a', value: {} }]);
  failsAt(0, { a: { x: 1 } }, [{ op: 'test', path: '/a', value: { y: 1 } }]);
});

test('rejects targets that do not exist', () => {
  failsAt(0, {}, [{ op: 'replace', path: '/a', value: 1 }]);
  failsAt(0, {}, [{ op: 'add', path: '/a/b', value: 1 }]);
  failsAt(0, {}, [{ op: 'copy', from: '/a', path: '/b' }]);
  failsAt(0, { a: 'text' }, [{ op: 'add', path: '/a/0', value: 1 }]);
  failsAt(0, { a: 'text' }, [{ op: 'test', path: '/a/length', value: 4 }]);
  failsAt(0, {}, [{ op: 'test', path: '/toString', value: 1 }]);
});

test('rejects bad array indexes', () => {
  for (const key of ['01', '-1', '1.5', '4', 'x', '', '1e0']) failsAt(0, [1, 2, 3], [{ op: 'add', path: `/${key}`, value: 0 }]);
  failsAt(0, [1], [{ op: 'remove', path: '/1' }]);
  failsAt(0, [1], [{ op: 'remove', path: '/-' }]);
  failsAt(0, [1], [{ op: 'replace', path: '/-', value: 1 }]);
});

test('rejects malformed operations', () => {
  failsAt(1, {}, [{ op: 'add', path: '/a', value: 1 }, { op: 'nope', path: '/a' }]);
  failsAt(0, {}, [{ op: 'add', path: '/a' }]);
  failsAt(0, { a: 1 }, [{ op: 'test', path: '/a' }]);
  failsAt(0, {}, [{ op: 'add', value: 1 }]);
  failsAt(0, { a: 1 }, [{ op: 'move', path: '/a' }]);
  failsAt(0, { a: 1 }, [{ op: 'remove', path: 'a' }]);
  failsAt(0, { '~2': 1 }, [{ op: 'remove', path: '/~2' }]);
  assert.deepEqual(applyPatch({}, [{ op: 'add', path: '/a', value: null }]), { a: null });
});

test('refuses to move a value into itself', () => {
  failsAt(0, { a: { b: {} } }, [{ op: 'move', from: '/a', path: '/a/b/c' }]);
  assert.deepEqual(applyPatch({ a: 1, ab: {} }, [{ op: 'move', from: '/a', path: '/ab/c' }]), { ab: { c: 1 } });
});

test('cannot reach the prototype', () => {
  failsAt(0, {}, [{ op: 'add', path: '/__proto__/polluted', value: true }]);
  failsAt(0, {}, [{ op: 'add', path: '/constructor/prototype/polluted', value: true }]);
  assert.equal({}.polluted, undefined);
  const result = applyPatch({}, [{ op: 'add', path: '/__proto__', value: { x: 1 } }]);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(JSON.stringify(result), '{"__proto__":{"x":1}}');
  const kept = applyPatch(JSON.parse('{"__proto__":{"y":2}}'), [{ op: 'add', path: '/a', value: 1 }]);
  assert.equal(JSON.stringify(kept), '{"__proto__":{"y":2},"a":1}');
});
