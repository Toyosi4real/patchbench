`src/patch.mjs` applies changes sent by clients. It is incomplete, it modifies its input, and a security review found that a patch can alter `Object.prototype`. Implement `applyPatch(document, operations)` to follow RFC 6902.

- Support `add`, `remove`, `replace`, `move`, `copy` and `test`, with RFC 6901 pointers, including `~0`, `~1`, `""` for the whole document, and `-` for the end of an array where the RFC allows it.
- Return the new document. Never modify `document` or `operations`, and never let the result share objects with either of them. If any operation fails, throw and leave no trace.
- Every failure throws a `PatchError` (exported from the same file) whose `index` is the position of the failing operation. Failures include: an unknown `op`, a missing `path`, `from` or `value`, a malformed pointer, a target that does not exist, a bad array index (such as `01`, `-1`, `1.5` or out of range), moving a value into itself, and a `test` that does not match.
- `test` compares by JSON equality: object key order does not matter, array order does.
- Only own properties count as existing. A key such as `__proto__` must be handled as ordinary data, never as the prototype.
- `value: null` is a real value. Removing the whole document leaves `null`.
