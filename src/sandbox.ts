import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SandboxSpec {
  /** The only directories the command may write to. The first is its working directory. */
  writable: string[];
  /** Extra directories it may read, overriding `hidden`. */
  readable?: string[];
  /** Directories it must not read. Home folders, other disks and the temporary folders are always hidden. */
  hidden: string[];
  /** Files and folders inside a writable directory that may be read but not changed. They must exist. */
  locked?: string[];
}

export interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
  truncated: boolean;
}

export type SandboxKind = 'seatbelt' | 'bubblewrap';

export function detectSandbox(): SandboxKind | null {
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) return 'seatbelt';
  if (process.platform === 'linux') {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (dir && existsSync(path.join(dir, 'bwrap'))) return 'bubblewrap';
    }
  }
  return null;
}

const real = (p: string): string => (existsSync(p) ? realpathSync(p) : path.resolve(p));
const nodeBinary = realpathSync(process.execPath);

/**
 * Holds files that are nobody's business: every user's folders, other disks, the temporary folders and what
 * Homebrew's services store, such as databases. /var/folders is where macOS gives each user a temporary folder
 * and app caches; TMPDIR names only the first, and only when nobody has pointed it elsewhere.
 */
const PRIVATE = [os.homedir(), '/Users', '/Volumes', os.tmpdir(), '/tmp', '/var/tmp', ...(process.platform === 'darwin' ? ['/var/folders', '/opt/homebrew/var', '/usr/local/var'] : [])];

/**
 * What a command needs to read to start Node: normally the folder it is installed in.
 * A lone binary in ~/bin would make that the home folder, and opening it would undo the sandbox,
 * so when the folder holds anything that must stay hidden, only the binary itself is allowed.
 */
export function nodeAccess(binary: string, hidden: string[]): string {
  const prefix = path.dirname(path.dirname(binary));
  const holds = (dir: string): boolean => !path.relative(prefix, real(dir)).split(path.sep).includes('..');
  return [...PRIVATE, ...hidden].some(holds) ? binary : prefix;
}

/** Seatbelt applies the last matching rule, so order matters: broad denials, then exceptions. */
export function seatbeltProfile(spec: SandboxSpec): string {
  const sub = (p: string): string => `(subpath ${JSON.stringify(real(p))})`;
  const all = (paths: string[]): string => paths.map(sub).join(' ');
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    // Without this a command could ask launchd or LaunchServices to start an unsandboxed process.
    '(deny mach-lookup)',
    '(deny appleevent-send)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    // macOS lets a program read the environment of any other process of the same user, and the bench's own holds API keys.
    // Either rule alone leaves that open.
    '(deny process-info* (target others))',
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    '(deny file-write*)',
    // Temporary folders are hidden whole: they hold other runs' trials and whatever else the machine keeps there.
    // So are every user's files and the other disks, not only this user's home folder.
    `(deny file-read* ${all([...PRIVATE, ...spec.hidden])})`,
    // Path resolution needs to stat parent folders; this exposes no file contents.
    '(allow file-read-metadata)',
    `(allow file-read* ${all([nodeAccess(nodeBinary, spec.hidden), ...(spec.readable ?? []), ...spec.writable])})`,
    `(allow file-write* ${all(spec.writable)} (literal "/dev/null"))`,
    // The folders themselves must stay what they are. Replaced by a link to somewhere else, the next
    // command, and the file tools outside the sandbox, would be let into whatever the link points to.
    `(deny file-write* ${spec.writable.map((p) => `(literal ${JSON.stringify(real(p))})`).join(' ')})`,
    ...(spec.locked?.length ? [`(deny file-write* ${all(spec.locked)})`] : []),
  ].join('\n');
}

export function bubblewrapArgs(spec: SandboxSpec): string[] {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  // An allowlist: anything not bound here, including the home folder, does not exist inside.
  for (const dir of ['/usr', '/bin', '/lib', '/lib64', '/etc/alternatives']) args.push('--ro-bind-try', dir, dir);
  const node = nodeAccess(nodeBinary, spec.hidden);
  args.push('--ro-bind', node, node);
  for (const dir of spec.readable ?? []) args.push('--ro-bind', real(dir), real(dir));
  for (const dir of spec.writable) args.push('--bind', real(dir), real(dir));
  // After the folders that hold them, so the later mount is the one that counts.
  for (const item of spec.locked ?? []) args.push('--ro-bind', real(item), real(item));
  return [...args, '--chdir', real(spec.writable[0]!)];
}

/**
 * Commands get their own process group, so the terminal's Ctrl-C never reaches them.
 * The groups still running are kept here for the bench to stop when it is interrupted.
 */
const liveGroups = new Set<number>();
export function trackGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  liveGroups.add(pid);
  child.once('exit', () => liveGroups.delete(pid));
}
export function killLiveGroups(): void {
  for (const pid of liveGroups) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * Stops programs that outlived their command by leaving its process group, which a trial could otherwise leave running
 * for good. They are recognised by working inside `dir` with nothing but the system as their parent, so a terminal
 * somebody opened there is left alone. On Linux bubblewrap already ends everything it started.
 */
export async function stopStrays(dir: string): Promise<void> {
  if (process.platform !== 'darwin') return;
  const root = real(dir);
  // Stopping one can orphan its own children, which are then found on the next pass.
  for (let pass = 0; pass < 3; pass++) {
    const listing = await new Promise<string>((resolve) => {
      execFile('/usr/sbin/lsof', ['-w', '-n', '-P', '-a', '-u', String(process.getuid!()), '-d', 'cwd', '-F', 'pRn'], { maxBuffer: 16_000_000 }, (_error, stdout) => resolve(stdout));
    });
    const strays = listing.split(/^p/m).flatMap((entry) => {
      const [, pid, parent, cwd] = /^(\d+)\nR(\d+)\n(?:f.*\n)?n(.*)/.exec(entry) ?? [];
      return parent === '1' && (cwd === root || cwd?.startsWith(`${root}/`)) ? [Number(pid)] : [];
    });
    if (!strays.length) return;
    for (const pid of strays) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  }
}

const MAX_OUTPUT = 200_000;
/** How long the output of a command that has ended may take to arrive. */
const PIPE_GRACE_MS = 2_000;

export async function runSandboxed(
  argv: string[], spec: SandboxSpec, timeoutMs: number, signal?: AbortSignal,
): Promise<CommandResult> {
  const kind = detectSandbox();
  if (!kind) throw new Error('No sandbox available. Use macOS, or install bubblewrap (bwrap) on Linux.');
  const cwd = spec.writable[0]!;
  const [command, args] = kind === 'seatbelt'
    ? ['/usr/bin/sandbox-exec', ['-p', seatbeltProfile(spec), ...argv]]
    : ['bwrap', [...bubblewrapArgs(spec), ...argv]];

  return await new Promise((resolve, reject) => {
    const child = spawn(command as string, args as string[], {
      cwd,
      detached: true, // its own process group, so a timeout can kill everything it started
      stdio: ['ignore', 'pipe', 'pipe'],
      // A fresh environment: API keys in the parent process must never reach model-written code.
      env: {
        PATH: [path.dirname(nodeBinary), '/usr/bin', '/bin'].join(path.delimiter),
        HOME: real(spec.writable[1] ?? cwd),
        TMPDIR: real(spec.writable[1] ?? cwd),
        LANG: 'en_US.UTF-8', TZ: 'UTC', NO_COLOR: '1', CI: '1',
      },
    });
    trackGroup(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    const collect = (chunk: Buffer): void => {
      const room = MAX_OUTPUT - size;
      if (chunk.length > room) truncated = true;
      if (room > 0) { chunks.push(chunk.subarray(0, room)); size += Math.min(room, chunk.length); }
    };
    const killGroup = (): void => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const onAbort = (): void => { timedOut = true; killGroup(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let pipes: NodeJS.Timeout | undefined;
    // On exit, kill background children too. They may hold the pipes open and outlive the command.
    // One that left the process group survives that, and waiting for it to let go of the pipes could take for ever.
    child.on('exit', () => {
      killGroup();
      clearTimeout(timer);
      pipes = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, PIPE_GRACE_MS);
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(pipes);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, output: Buffer.concat(chunks).toString('utf8'), timedOut, truncated });
    });
  });
}

export const nodeExecutable = nodeBinary;
