`src/lock.mjs` protects a shared file. Writers can wait forever while readers keep arriving, and waiting cannot be cancelled. Rewrite `RwLock` as described.

**Acquiring.** `lock.acquire(mode, { signal } = {})`, where `mode` is `'read'` or `'write'`, returns a promise for a handle. Any number of readers may hold the lock together, or one writer alone. Any other mode rejects with a `TypeError`.

- Requests are served strictly in order. A reader that arrives while anything is waiting must also wait. When a reader reaches the front, it and all the readers directly behind it get the lock together.
- `lock.tryAcquire(mode)` returns a handle, or `null` if the request would have to wait.

**Handles.** `handle.mode` is `'read'`, `'write'` or `'released'`.

- `handle.release()` gives up the lock. Calling it again does nothing.
- `handle.downgrade()` turns a write handle into a read handle without letting a writer in between. It throws an `Error` unless the mode is `'write'`.
- `handle.upgrade({ signal } = {})` returns a promise that resolves, with no value, once this read handle has become a write handle. It waits for all other readers to release, and goes ahead of every waiting request. While an upgrade is waiting, no new request gets the lock. The handle keeps its read lock and its mode stays `'read'` until then.
- `upgrade` rejects with an `Error` whose `code` is `'NOT_READER'` if the mode is not `'read'`, and `'UPGRADE_CONFLICT'` if any handle, including this one, already has an upgrade waiting, since both could never succeed. The handle keeps its read lock.
- Releasing a handle whose upgrade is waiting rejects that upgrade with `code` `'RELEASED'`.

**Cancelling.** If `signal` is already aborted, or is aborted while waiting, the promise rejects with `signal.reason` and the request is forgotten. A cancelled upgrade keeps its read lock. Requests that no longer have a reason to wait must proceed immediately. An abort after the lock was granted has no effect. For `upgrade`, the checks above come before the signal. Once a promise has settled, no listener may remain on its signal.

**State.** `lock.state` returns `{ readers, writer, waiting }`: the number of read handles held, whether a write handle is held, and the number of requests waiting including an upgrade. It must be correct immediately after any call, before promises have had time to run. The same holds for `handle.mode`.
