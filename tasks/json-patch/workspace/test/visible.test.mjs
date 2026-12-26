import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch } from '../src/patch.mjs';

test('replaces a nested value', () => {
  assert.deepEqual(applyPatch({ a: { b: 1 } }, [{ op: 'replace', path: '/a/b', value: 2 }]), { a: { b: 2 } });
});

test('inserts into the middle of an array', () => {
  assert.deepEqual(applyPatch({ a: [1, 3] }, [{ op: 'add', path: '/a/1', value: 2 }]), { a: [1, 2, 3] });
});
