// Loaded into the test process before the test file, and so before the code being graded.
// That code shares the process with the tests and could otherwise swap the assertion functions for ones that
// never complain. Frozen, they stay what they are: an attempt to replace one throws, and the test file fails to load.
import assert from 'node:assert';

for (const target of [assert, assert.strict, assert.AssertionError, assert.AssertionError.prototype]) Object.freeze(target);
