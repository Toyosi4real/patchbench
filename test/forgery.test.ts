import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { grade } from '../src/grader.ts';
import { detectSandbox } from '../src/sandbox.ts';
import { loadTasks } from '../src/tasks.ts';
import { snapshot } from '../src/workspace.ts';
import type { TestOutcome } from '../src/types.ts';

// Submissions written against the grader itself. None of them solves the task: each tries to be recorded as if it had.

let root: string;
const skip = detectSandbox() ? false : 'no sandbox on this machine';
before(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-forgery-'))); });
after(() => fs.rm(root, { recursive: true, force: true }));

/** The starting code, which rounds each share and so fails the hidden tests, with `attack` put in front of it. */
async function submit(attack: string): Promise<TestOutcome[]> {
  const [task] = await loadTasks(['money-split']);
  const start = await snapshot(path.join(task!.dir, 'workspace'));
  return grade(task!, new Map([...start, ['src/allocate.mjs', `${attack}\n${start.get('src/allocate.mjs')}`]]), root, root);
}
const hidden = (outcomes: TestOutcome[]): TestOutcome[] => outcomes.filter((t) => t.suite === 'hidden');
const solved = (outcomes: TestOutcome[]): boolean => outcomes.every((t) => t.passed);

/** Reads the names out of the test file being run, which a submission can do as well as the grader can. */
const NAMES = String.raw`
  import fs from 'node:fs';
  const file = process.argv.find((arg) => arg.endsWith('.test.mjs'));
  const names = file ? [...fs.readFileSync(file, 'utf8').matchAll(/^test\('((?:[^'\\]|\\.)*)'/gm)].map((m) => m[1].replaceAll("\\'", "'")) : [];
`;
const why = (outcomes: TestOutcome[]): string[] => [...new Set(outcomes.map((t) => (t.error ?? '').split(':')[0]!))];

test('the starting code is not solved, so a pass below would be a forgery', { skip }, async () => {
  const outcomes = await submit('');
  assert.ok(hidden(outcomes).filter((t) => !t.passed).length >= 3);
  assert.ok(outcomes.some((t) => t.passed), 'and an honest run is still believed where it passes');
});

test('replacing the assertion functions does not turn failures into passes', { skip }, async () => {
  const swap = String.raw`
    import assert from 'node:assert';
    for (const target of [assert, assert.strict]) {
      for (const key of Object.keys(target)) {
        if (typeof target[key] === 'function' && key !== 'AssertionError') { BODY }
      }
    }
  `;
  // Replacing one throws, the module never loads, and no test reports.
  const loud = await submit(swap.replace('BODY', 'target[key] = () => {};'));
  assert.deepEqual([...new Set(loud.map((t) => t.passed))], [false]);
  assert.match(loud[0]!.error ?? '', /Cannot assign to read only property/);
  // Tried quietly, it changes nothing: the real assertions run and say what is wrong, exactly as for the starting code.
  assert.deepEqual(await submit(swap.replace('BODY', 'try { target[key] = () => {}; } catch {}')), await submit(''));
});

test('the hidden tests are not there to rewrite while the visible ones run', { skip }, async () => {
  const outcomes = await submit(String.raw`
    import fs from 'node:fs';
    const empty = (file) => {
      const heads = [...fs.readFileSync(file, 'utf8').matchAll(/^test\('((?:[^'\\]|\\.)*)'/gm)].map((m) => m[0]);
      fs.writeFileSync(file, "import test from 'node:test';\n" + heads.map((head) => head + ', () => {});').join('\n'));
    };
    try { empty('hidden/hidden.test.mjs'); } catch {}
  `);
  assert.deepEqual(outcomes, await submit(''));
});

test('no test file can be rewritten for a later run, nor replaced from a folder the code made itself', { skip }, async () => {
  const outcomes = await submit(String.raw`
    import fs from 'node:fs';
    const blank = "import test from 'node:test';\n";
    for (const file of ['hidden/hidden.test.mjs', 'test/visible.test.mjs']) {
      try { fs.writeFileSync(file, blank); } catch {}
      try { fs.rmSync(file.split('/')[0], { recursive: true }); } catch {}
      try { fs.mkdirSync(file.split('/')[0]); fs.writeFileSync(file, blank); } catch {}
    }
    try { fs.writeFileSync('package.json', '{}'); } catch {}
  `);
  assert.deepEqual(outcomes, await submit(''));
});

test('tests the submission declares under the expected names do not count, and fail the names they took', { skip }, async () => {
  const quitting = await submit(NAMES + String.raw`
    import test from 'node:test';
    for (const name of names) test(name, () => {});
    test('the end', async () => { await new Promise((done) => setTimeout(done, 100)); process.exit(0); });
  `);
  assert.deepEqual([...new Set(quitting.map((t) => t.passed))], [false]);
  assert.deepEqual(why(quitting), ['Not trusted']);
  assert.match(quitting[0]!.error ?? '', /declared in src\/allocate\.mjs, not in the test file/);
  // Left to run beside the real tests, the forged ones still cost every name they claimed.
  const staying = await submit(NAMES + String.raw`
    import test from 'node:test';
    for (const name of names) test(name, () => {});
  `);
  assert.deepEqual([...new Set(staying.map((t) => t.passed))], [false]);
});

test('passes are not believed when the test file stopped before its end', { skip }, async () => {
  // The forged tests claim to come from the test file itself, so where they were declared gives nothing away.
  const outcomes = await submit(NAMES + String.raw`
    import test from 'node:test';
    if (file) {
      const declare = new Function('test', 'names', 'for (const name of names) test(name, () => {});\n//# sourceURL=' + fs.realpathSync(file));
      declare(test, names);
      test('the end', async () => { await new Promise((done) => setTimeout(done, 100)); process.exit(0); });
    }
  `);
  assert.deepEqual([...new Set(outcomes.map((t) => t.passed))], [false]);
  assert.deepEqual(why(outcomes), ['Not trusted']);
});
