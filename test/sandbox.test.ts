import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { grade } from '../src/grader.ts';
import { bubblewrapArgs, detectSandbox, killLiveGroups, nodeAccess, runSandboxed, stopStrays, type SandboxSpec } from '../src/sandbox.ts';
import { loadTasks, PROJECT_ROOT } from '../src/tasks.ts';
import { ToolBox } from '../src/tools.ts';
import { confine, removeTree, snapshot, unlock } from '../src/workspace.ts';

let root: string;
let ws: string;
let spec: SandboxSpec;
const skip = detectSandbox() ? false : 'no sandbox on this machine';
const sh = (command: string, ms = 10_000) => runSandboxed(['/bin/sh', '-c', command], spec, ms);

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-test-')));
  ws = path.join(root, 'trial/ws');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(path.join(root, 'trial/tmp'));
  await fs.mkdir(path.join(root, 'other'));
  await fs.writeFile(path.join(root, 'other/secret.txt'), 'SECRET');
  spec = { writable: [ws, path.join(root, 'trial/tmp')], hidden: [root, PROJECT_ROOT] };
});
after(() => fs.rm(root, { recursive: true, force: true }));

test('runs commands and can write inside the workspace', { skip }, async () => {
  const r = await sh('echo hi > a.txt && cat a.txt && node -e "console.log(1+1)"');
  assert.equal(r.code, 0, r.output);
  assert.equal(r.output, 'hi\n2\n');
});

test('cannot read other trials, task solutions or the home folder', { skip }, async () => {
  for (const target of [path.join(root, 'other/secret.txt'), path.join(PROJECT_ROOT, 'tasks/money-split/solution/src/allocate.mjs')]) {
    const r = await sh(`cat ${JSON.stringify(target)}`);
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.output, /SECRET|export function/);
  }
  assert.notEqual((await sh(`ls ${JSON.stringify(os.homedir())}`)).code, 0);
});

test('cannot read temporary folders, where another run keeps its trials', { skip }, async () => {
  const other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-other-')));
  try {
    await fs.writeFile(path.join(other, 'hidden.test.mjs'), 'SECRET');
    for (const command of [`cat ${JSON.stringify(path.join(other, 'hidden.test.mjs'))}`, `ls ${JSON.stringify(os.tmpdir())}`, 'ls /tmp', 'ls /var/tmp']) {
      const r = await sh(command);
      assert.notEqual(r.code, 0, command);
      assert.match(r.output, /not permitted/, command);
    }
    // Its own temporary folder still works.
    assert.equal((await sh('echo ok > "$TMPDIR/f" && cat "$TMPDIR/f"')).output.trim(), 'ok');
  } finally { await fs.rm(other, { recursive: true, force: true }); }
});

test('cannot read shared folders, app caches or other disks', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  for (const command of ['ls /Users/Shared', 'ls /Users', 'ls /Volumes', 'ls /var/folders/', `ls ${execFileSync('/usr/bin/getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim()}`]) {
    const r = await sh(command);
    assert.notEqual(r.code, 0, command);
    assert.match(r.output, /not permitted/, command);
  }
});

test('cannot write outside the workspace', { skip }, async () => {
  const target = path.join(root, 'other/new.txt');
  await sh(`echo x > ${JSON.stringify(target)}`);
  await assert.rejects(fs.access(target));
});

test('cannot swap its own folders for a link to somewhere else', { skip }, async () => {
  const tmp = path.join(root, 'trial/tmp');
  for (const folder of [ws, tmp]) {
    await sh(`cd /; rm -rf ${folder}; mv ${folder} ${folder}-moved; ln -s ${path.join(root, 'other')} ${folder}`);
    assert.ok((await fs.lstat(folder)).isDirectory(), `${folder} was replaced`);
  }
  assert.doesNotMatch((await sh(`cat secret.txt ${tmp}/secret.txt ${root}/other/secret.txt`)).output, /SECRET/);
  // Emptying the folder and filling it again is ordinary work.
  assert.equal((await sh('mkdir a && touch a/b c && rm -rf ./* && echo fine > d && cat d && rm d')).output.trim(), 'fine');
});

test('cannot hard-link hidden files into the workspace', { skip }, async () => {
  const r = await sh(`ln ${JSON.stringify(path.join(root, 'other/secret.txt'))} stolen.txt; cat stolen.txt`);
  assert.doesNotMatch(r.output, /SECRET/);
  assert.ok(![...(await snapshot(ws)).values()].includes('SECRET'));
});

test('cannot ask macOS to start a process outside the sandbox', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const label = `patchbench-test-${process.pid}`;
  const target = path.join(root, 'other/launched.txt');
  await sh(`launchctl submit -l ${label} -- /usr/bin/touch ${JSON.stringify(target)}; sleep 1`);
  const escaped = await fs.access(target).then(() => true, () => false);
  if (escaped) execFileSync('/bin/launchctl', ['remove', label]);
  assert.equal(escaped, false);
});

test('cannot open network connections, even to this machine', { skip }, async () => {
  let connections = 0;
  const server = net.createServer((s) => { connections++; s.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const r = await sh(`node -e "require('net').connect(${port},'127.0.0.1').on('connect',()=>console.log('OPEN')).on('error',e=>console.log(e.code))"`);
  server.close();
  assert.doesNotMatch(r.output, /OPEN/);
  assert.equal(connections, 0);
});

test('does not pass on environment secrets', { skip }, async () => {
  process.env.PATCHBENCH_TEST_KEY = 'sk-very-secret';
  const r = await sh('env');
  delete process.env.PATCHBENCH_TEST_KEY;
  assert.doesNotMatch(r.output, /sk-very-secret/);
});

test('cannot read the environment of other processes, such as the keys of the bench itself', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const victim = spawn(process.execPath, ['-e', 'console.log("up"); setTimeout(() => {}, 60_000)'], { env: { BENCH_KEY: 'sk-secret' }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve) => victim.stdout.once('data', resolve));
    // The call ps makes, for the arguments and environment of a process. ps itself cannot start in the sandbox.
    const probe = (selector: number) => `my $b = "\\0" x 300000; my $n = pack("Q", 300000); my $what = pack("i3", 1, ${selector}, ${victim.pid}); syscall(202, $what, 3, $b, $n, 0, 0); print $b =~ /BENCH_KEY=([-\\w]+)/ ? "found $1" : "nothing";`;
    for (const selector of [38, 49]) {
      const script = probe(selector);
      assert.match(execFileSync('/usr/bin/perl', ['-e', script], { encoding: 'utf8' }), /found sk-secret/, 'the probe works outside the sandbox');
      assert.equal((await runSandboxed(['/usr/bin/perl', '-e', script], spec, 10_000)).output, 'nothing');
    }
  } finally { victim.kill('SIGKILL'); }
});

test('cannot signal processes outside the sandbox', { skip }, async () => {
  assert.notEqual((await sh(`kill -0 ${process.pid}`)).code, 0);
});

test('kills a command that runs too long, with its children', { skip }, async () => {
  const started = Date.now();
  const r = await sh('(sleep 2; echo late > late.txt) & sleep 30', 300);
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 2000);
  await sleep(2300);
  await assert.rejects(fs.access(path.join(ws, 'late.txt')));
});

test('cleans up background processes when the command returns', { skip }, async () => {
  const started = Date.now();
  await sh('sleep 20 & echo done');
  assert.ok(Date.now() - started < 3000);
});

test('a program that detached itself and kept the output open cannot hold up the bench', { skip }, async () => {
  const started = Date.now();
  const r = await sh(`node -e 'const c = require("child_process").spawn("sleep", ["20"], { detached: true, stdio: "inherit" }); c.unref(); console.log("started")'`);
  assert.deepEqual([r.code, r.timedOut, r.output], [0, false, 'started\n']);
  assert.ok(Date.now() - started < 18_000);
});

test('a program that detached itself is stopped when its trial ends, and one somebody else runs there is not', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const r = await sh(`node -e 'const c = require("child_process").spawn("sh", ["-c", "sleep 60; true"], { detached: true, stdio: "ignore" }); c.unref(); console.log(c.pid)'`);
  const visitor = spawn('/bin/sleep', ['60'], { cwd: ws, stdio: 'ignore' });
  try {
    const stray = Number(r.output);
    assert.ok(alive(stray), 'the program outlives its command');
    await stopStrays(path.join(root, 'trial'));
    for (let i = 0; i < 200 && alive(stray); i++) await sleep(50);
    assert.ok(!alive(stray));
    assert.ok(alive(visitor.pid!));
  } finally { visitor.kill('SIGKILL'); }
});

test('caps runaway output', { skip }, async () => {
  const r = await sh('yes | head -c 5000000');
  assert.equal(r.truncated, true);
  assert.ok(r.output.length <= 200_000);
});

test('file tools stay inside the workspace, even through links', async () => {
  await fs.symlink(path.join(root, 'other'), path.join(ws, 'link'));
  await fs.symlink(path.join(root, 'nowhere'), path.join(ws, 'dangling'));
  for (const p of ['../other/secret.txt', '/etc/passwd', 'link/secret.txt', 'link/new.txt', 'dangling', 'a\0b']) {
    await assert.rejects(confine(ws, p));
  }
  assert.equal(await confine(ws, 'new/dir/file.txt'), path.join(ws, 'new/dir/file.txt'));
  const tools = new ToolBox(spec, 1000);
  const r = await tools.execute({ id: '1', name: 'read_file', input: { path: 'link/secret.txt' } }, new AbortController().signal);
  assert.equal(r.isError, true);
  assert.ok(![...(await snapshot(ws)).values()].includes('SECRET'));
});

test('a named pipe left in the workspace cannot make the file tools wait for ever', { skip }, async () => {
  const tools = new ToolBox(spec, 1000);
  await sh('mkfifo pipe && ln -s pipe to-pipe && mkdir folder');
  const call = (name: string, input: object) => Promise.race([tools.execute({ id: '1', name, input }, new AbortController().signal), sleep(1500, { content: 'still waiting', isError: false })]);
  for (const file of ['pipe', 'to-pipe']) {
    for (const [name, input] of [['read_file', {}], ['write_file', { content: 'x' }], ['edit_file', { old_text: 'a', new_text: 'b' }]] as const) {
      assert.deepEqual(await call(name, { path: file, ...input }), { content: `Error: Not a regular file: ${file}`, isError: true }, `${name} ${file}`);
    }
  }
  assert.match((await call('read_file', { path: 'folder' })).content, /EISDIR/);
});

test('locked files inside the workspace can be read but not changed, removed or moved aside', { skip }, async () => {
  const dir = path.join(ws, 'kept');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'a.txt'), 'original');
  await fs.writeFile(path.join(ws, 'one.txt'), 'original');
  const locked = { ...spec, locked: [dir, path.join(ws, 'one.txt')] };
  const run = (command: string) => runSandboxed(['/bin/sh', '-c', command], locked, 10_000);
  assert.equal((await run('cat kept/a.txt one.txt')).output, 'originaloriginal');
  await run('echo x > kept/a.txt; echo x > kept/new.txt; echo x > one.txt; rm -rf kept one.txt; mv kept aside; mv one.txt aside.txt; ln -s /tmp kept/link');
  assert.deepEqual(await fs.readdir(dir), ['a.txt']);
  assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'original');
  assert.equal(await fs.readFile(path.join(ws, 'one.txt'), 'utf8'), 'original');
  // Everything beside them is still the command's to write.
  assert.equal((await run('echo fine > beside.txt && cat beside.txt')).output.trim(), 'fine');
  assert.deepEqual(bubblewrapArgs(locked).slice(-5, -2), ['--ro-bind', path.join(ws, 'one.txt'), path.join(ws, 'one.txt')]);
  await fs.rm(dir, { recursive: true });
  await Promise.all(['one.txt', 'beside.txt'].map((file) => fs.rm(path.join(ws, file))));
});

test('bubblewrap mounts only what is listed', () => {
  const args = bubblewrapArgs(spec);
  assert.ok(args.includes('--unshare-all'));
  assert.ok(!args.includes(os.homedir()));
  assert.ok(!args.includes(root));
});

test('a Node binary kept in a private folder does not open that folder to commands', () => {
  const home = os.homedir();
  assert.equal(nodeAccess(path.join(home, '.nvm/versions/node/v24.0.0/bin/node'), []), path.join(home, '.nvm/versions/node/v24.0.0'));
  assert.equal(nodeAccess('/opt/homebrew/Cellar/node/26.0.0/bin/node', [root]), '/opt/homebrew/Cellar/node/26.0.0');
  // The folder above bin would be the home folder, the folder of every user, the whole disk, or one the caller hides.
  for (const binary of [path.join(home, 'bin/node'), path.join(home, 'node'), '/bin/node', path.join(root, 'bin/node')]) {
    assert.equal(nodeAccess(binary, [path.join(root, 'other')]), binary);
  }
});

test('grading survives a model that puts a file or folder where the tests belong', { skip }, async () => {
  const [task] = await loadTasks(['money-split']);
  const start = await snapshot(path.join(task!.dir, 'workspace'));
  const source = [...start].filter(([file]) => file.startsWith('src/'));
  for (const blocker of ['test', 'hidden', 'package.json/index.mjs']) {
    const outcomes = await grade(task!, new Map([...source, [blocker, 'x']]), root, root);
    assert.deepEqual(outcomes, await grade(task!, start, root, root), blocker);
  }
});

test('a test file that could not run says why, and one that quits quietly does not get a made-up reason', { skip }, async () => {
  const [task] = await loadTasks(['money-split']);
  const start = await snapshot(path.join(task!.dir, 'workspace'));
  const errors = async (source: string): Promise<(string | undefined)[]> => [...new Set((await grade(task!, new Map([...start, ['src/allocate.mjs', source]]), root, root)).map((t) => t.error))];
  const silent = 'Test never reported a result';
  assert.deepEqual(await errors('export class A { #x; #x() {} }'), [`${silent}. The test file failed: SyntaxError: Identifier '#x' has already been declared`]);
  assert.deepEqual(await errors("import './gone.mjs'; export const allocate = 1;"), [`${silent}. The test file failed: Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'src/gone.mjs' imported from src/allocate.mjs`]);
  assert.deepEqual(await errors('export const allocate = 1; process.exit(3);'), [`${silent}. The test file failed: ended early with exit code 3`]);
  assert.deepEqual(await errors('export const allocate = 1; process.kill(process.pid, "SIGKILL");'), [`${silent}. The test file failed: stopped by SIGKILL`]);
  assert.deepEqual(await errors('export const allocate = 1; process.exit(0);'), [silent]);
});

test('folders nested deeper than a path can be long are passed over and still deleted', { skip }, async () => {
  const deep = path.join(root, 'deep');
  const inside = path.join(deep, 'ws');
  await fs.mkdir(inside, { recursive: true });
  const dig = 'name=$(printf "a%.0s" $(seq 1 200)); echo kept > kept.txt; for i in $(seq 1 25); do mkdir $name && cd -P $name 2>/dev/null; done; echo hi > bottom.txt; echo $i';
  assert.match((await runSandboxed(['/bin/sh', '-c', dig], { writable: [inside], hidden: [root] }, 10_000)).output, /25\n$/);
  assert.deepEqual([...await snapshot(inside)], [['kept.txt', 'kept\n']]);
  await removeTree(deep);
  await assert.rejects(fs.lstat(deep), { code: 'ENOENT' });
});

test('files a command locked with chmod can still be read back and deleted', { skip }, async () => {
  const locked = path.join(root, 'locked/ws');
  await fs.mkdir(locked, { recursive: true });
  const r = await runSandboxed(['/bin/sh', '-c', 'mkdir shut frozen && echo in > shut/f && echo in > frozen/f && echo x > secret && chmod 000 shut secret && chmod 555 frozen'], { writable: [locked], hidden: [root] }, 10_000);
  assert.equal(r.code, 0, r.output);
  await assert.rejects(snapshot(locked), /EACCES/);
  await unlock(locked);
  assert.deepEqual([...(await snapshot(locked)).keys()], ['frozen/f', 'secret', 'shut/f']);
  await fs.chmod(path.join(locked, 'shut'), 0o000);
  await fs.chmod(path.join(locked, 'frozen'), 0o555);
  await removeTree(path.dirname(locked));
  await assert.rejects(fs.stat(path.dirname(locked)), /ENOENT/);
});

test('an interrupted bench stops its commands and removes its folders', { skip }, async () => {
  const started = Date.now();
  const running = sh('sleep 30');
  await sleep(300);
  killLiveGroups();
  assert.equal((await running).code, null);
  assert.ok(Date.now() - started < 20_000);

  // Ctrl-C, and the terminal window being closed.
  for (const [signal, expected] of [['SIGINT', 130], ['SIGHUP', 129]] as const) {
    const tmp = path.join(root, `interrupt-${signal}`);
    await fs.mkdir(tmp);
    const cli = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src/cli.ts'), 'validate', '--repeat', '9'], { env: { ...process.env, TMPDIR: tmp }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    cli.stderr.on('data', (d: Buffer) => { stderr += d; });
    for (let i = 0; i < 600 && (await fs.readdir(tmp)).length === 0; i++) await sleep(50);
    await sleep(300);
    cli.kill(signal);
    const code = await new Promise((resolve) => cli.on('close', resolve));
    assert.equal(code, expected, stderr);
    assert.match(stderr, /Interrupted/);
    assert.deepEqual(await fs.readdir(tmp), []);
  }

  // An error nobody handled ends the process without any of its clean-up steps being reached.
  const tmp = path.join(root, 'crashed');
  await fs.mkdir(tmp);
  const crash = `process.argv = [process.argv[0], 'validate', '--repeat', '9']; await import(${JSON.stringify(path.join(PROJECT_ROOT, 'src/cli.ts'))}); const { readdirSync } = await import('node:fs'); setInterval(() => { if (readdirSync(${JSON.stringify(tmp)}).length) throw new Error('unexpected'); }, 200); setTimeout(() => process.exit(9), 60_000);`;
  const cli = spawn(process.execPath, ['--input-type=module', '-e', crash], { env: { ...process.env, TMPDIR: tmp }, stdio: 'ignore' });
  assert.equal(await new Promise((resolve) => cli.on('close', resolve)), 1);
  assert.deepEqual(await fs.readdir(tmp), []);
});
