#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareRuns, exitCode, loadSide, markdownCompare, textCompare, writeCompareDashboard } from './compare.ts';
import { loadConfig } from './config.ts';
import { Journal, MissingRun } from './journal.ts';
import { buildReport, markdownReport, spentLine, textReport, writeDashboard } from './report.ts';
import { abandon, runBench } from './runner.ts';
import { detectSandbox } from './sandbox.ts';
import { loadTasks, parseTaskFilter, PROJECT_ROOT } from './tasks.ts';
import { validateAll } from './validate.ts';

const HELP = `patchbench: test AI coding models on real tasks with hidden tests

  validate                 Check that every task is fair and solvable
      --tasks <a,b>        Only these tasks
      --repeat <n>         Grade each solution n times, to catch a test that only sometimes passes
      --fresh              Grade the starting code again instead of using the grade saved last time
  list                     List the tasks
      --tasks <a,b>        Only these tasks
  run --config <file>      Run the bench, or continue a run that stopped
      --run <name>         Name of the run (default: the config file's name)
      --tasks <a,b>        Only these tasks
  report --run <name>      Print the results and rebuild the dashboard
      --markdown <file>    Also write the results as a Markdown table (run takes this too)
      --json <file>        Also write the summary and every trial result as JSON
  compare <baseline> <candidate>
                           Regression gate: pair two stored runs task by task.
                           Each is a run name, a run folder or a results .jsonl
                           file; join several with commas. Exits 1 on a
                           supported regression, 2 when the runs cannot be compared.
      --baseline-model <id>, --candidate-model <id>
                           Which model on each side (default: models of the same name)
      --alpha <p>          p-value needed to call a change (default 0.05)
      --max-drop <points>  Drop in solve rate that is tolerated (default 0)
      --clear-within <points>
                           Give an all-clear only when a larger drop is ruled out (default 10)
      --require-evidence   Exit 3 when there is too little evidence either way
      --markdown <file>    Write a summary for a pull-request comment
      --json <file>        Write the full report as JSON
      --html <file>        Where to write the comparison dashboard
`;

const runDirectory = (name: string): string => {
  if (!/^[\w.-]+$/.test(name) || /^\.+$/.test(name)) {
    throw new Error(`"${name}" cannot be a run name, which may only use letters, digits, dot, dash and underscore. Choose one with --run, such as --run ${name.replaceAll(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '') || 'first'}`);
  }
  return path.join(PROJECT_ROOT, 'runs', name);
};

/** The saved runs, newest first, for somebody who does not remember what a run was called. */
async function savedRuns(): Promise<string> {
  const root = path.join(PROJECT_ROOT, 'runs');
  const found = await Promise.all((await fs.readdir(root).catch(() => [])).map(async (name) => ({ name, at: (await fs.stat(path.join(root, name, 'manifest.json')).catch(() => null))?.mtimeMs })));
  const names = found.filter((run) => run.at !== undefined).sort((a, b) => b.at! - a.at!).map((run) => run.name);
  return names.length ? ` Saved runs: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}.` : ' There are no saved runs yet.';
}

async function report(name: string, files: { markdown?: string; json?: string } = {}): Promise<void> {
  const journal = new Journal(runDirectory(name));
  const manifest = await journal.manifest().catch(async (error: unknown) => {
    throw error instanceof MissingRun ? new Error(`${error.message}.${await savedRuns()}`) : error;
  });
  const result = buildReport(manifest, await journal.results());
  console.log(`\n${textReport(result)}\n\nDashboard: ${await writeDashboard(journal, result)}`);
  await save(files.markdown, 'Markdown: ', markdownReport(result));
  await save(files.json, 'JSON:     ', `${JSON.stringify(result, null, 2)}\n`);
}

/** Writes a summary where it was asked for, creating the folder if need be. */
async function save(file: string | undefined, label: string, text: string): Promise<void> {
  if (file === undefined) return;
  await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await fs.writeFile(file, text);
  console.log(`${label} ${file}`);
}

const OPTIONS = {
  config: { type: 'string' }, run: { type: 'string' }, tasks: { type: 'string' }, repeat: { type: 'string' }, fresh: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  'baseline-model': { type: 'string' }, 'candidate-model': { type: 'string' }, alpha: { type: 'string' }, 'max-drop': { type: 'string' }, 'clear-within': { type: 'string' },
  'require-evidence': { type: 'boolean' }, markdown: { type: 'string' }, json: { type: 'string' }, html: { type: 'string' },
} as const;

/** What each command acts on. Anything else on the line is refused: `report --tasks a` would otherwise report every task without a word. */
const COMMANDS: Record<string, { options: (keyof typeof OPTIONS)[]; values?: number }> = {
  list: { options: ['tasks'] },
  validate: { options: ['tasks', 'repeat', 'fresh'] },
  run: { options: ['config', 'run', 'tasks', 'markdown', 'json'] },
  report: { options: ['run', 'markdown', 'json'] },
  // compare checks its own two values, since a mistake there has its own exit code.
  compare: { options: ['baseline-model', 'candidate-model', 'alpha', 'max-drop', 'clear-within', 'require-evidence', 'markdown', 'json', 'html'], values: Infinity },
};

function checkUsage(command: string, extra: string[], given: string[]): void {
  const known = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!known) throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  const flags = (names: string[]): string => names.map((name) => `--${name}`).join(', ');
  const strange = given.filter((name) => !(known.options as string[]).includes(name));
  if (strange.length) throw new Error(`${command} does not take ${flags(strange)}. It takes ${flags(known.options)}.`);
  if (extra.length > (known.values ?? 0)) {
    const hint = known.options.includes('tasks') ? ` To choose tasks, use --tasks ${extra.join(',')}.` : command === 'report' ? ` To choose a run, use --run ${extra[0]}.` : '';
    throw new Error(`${command} does not take "${extra.join(' ')}".${hint}`);
  }
}

/** The command, read leniently, so that it is known even when the rest of the line is rejected. */
const commandName = (): string | undefined => parseArgs({ allowPositionals: true, strict: false, options: OPTIONS }).positionals[0];

// When what reads the output goes away, as in `run ... | head`, the work goes on without it: a run that has been paid for
// is still saved, and the gate still exits with its own code instead of the 1 of a crash, which would mean a regression.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') throw error; });
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: OPTIONS });
  const command = positionals[0];
  if (values.help || !command) return void console.log(HELP);
  checkUsage(command, positionals.slice(1), Object.keys(values));
  const taskFilter = parseTaskFilter(values.tasks);

  // Commands and agents run in groups of their own, so they would outlive the bench, some of them still spending money.
  // This covers Ctrl-C and a closed terminal as well as an unexpected error that ends the process.
  process.on('exit', abandon);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.once(signal, () => {
      console.error(command === 'run' ? '\nInterrupted. Finished trials are saved; run the same command again to continue.' : '\nInterrupted.');
      process.exit(code);
    });
  }

  switch (command) {
    case 'list':
      for (const t of await loadTasks(taskFilter)) console.log(`${t.id.padEnd(16)} ${t.difficulty.padEnd(7)} ${t.category.padEnd(16)} ${t.title}`);
      return;
    case 'validate':
      if (values.repeat !== undefined && !/^[1-9]\d?$/.test(values.repeat)) throw new Error(`--repeat needs a whole number from 1 to 99, not "${values.repeat}"`);
      if (await validateAll(taskFilter, undefined, console.log, Number(values.repeat ?? 1), values.fresh)) process.exitCode = 1;
      return;
    case 'run': {
      if (!values.config) throw new Error('run needs --config <file>');
      if (!detectSandbox()) throw new Error('No sandbox available. Use macOS, or install bubblewrap (bwrap) on Linux.');
      const name = values.run ?? path.basename(values.config, '.json');
      const { spent, unpriced, notStarted, errors } = await runBench(name, runDirectory(name), await loadConfig(values.config), await loadTasks(taskFilter), console.log);
      await report(name, values);
      console.log(spentLine(spent, unpriced));
      if (notStarted || errors) process.exitCode = 2;
      return;
    }
    case 'report':
      if (!values.run) throw new Error(`report needs --run <name>.${await savedRuns()}`);
      return await report(values.run, values);
    case 'compare': {
      const number = (flag: 'alpha' | 'max-drop' | 'clear-within'): number | undefined => {
        if (values[flag] === undefined) return undefined;
        if (values[flag].trim() === '' || !Number.isFinite(Number(values[flag]))) throw new Error(`--${flag} needs a number, not "${values[flag]}"`);
        return Number(values[flag]);
      };
      // A gate that cannot do its work must not look like a regression, or like a pass.
      let result;
      try {
        if (positionals.length !== 3) throw new Error('compare needs a baseline and a candidate: compare <baseline> <candidate>');
        const given = { baselineModel: values['baseline-model'], candidateModel: values['candidate-model'], alpha: number('alpha'), maxDrop: number('max-drop'), clearWithin: number('clear-within') };
        result = compareRuns(await loadSide(positionals[1]!), await loadSide(positionals[2]!), Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)));
      } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 2;
        return;
      }
      console.log(`\n${textCompare(result)}\n`);
      await save(values.markdown, 'Markdown: ', markdownCompare(result));
      await save(values.json, 'JSON:     ', `${JSON.stringify(result, null, 2)}\n`);
      const [only] = result.pairs;
      const who = result.pairs.length === 1 && only!.baseline.modelId !== only!.candidate.modelId ? `-${only!.baseline.modelId}-vs-${only!.candidate.modelId}` : '';
      const name = (result.baseline === result.candidate ? `${result.baseline}${who}` : `${result.baseline}-vs-${result.candidate}${who}`).replaceAll(/[^\w.-]+/g, '-');
      console.log(`Dashboard: ${await writeCompareDashboard(result, values.html ?? path.join(PROJECT_ROOT, 'runs', 'comparisons', `${name}.html`))}`);
      process.exitCode = exitCode(result, values['require-evidence']);
      return;
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  // For the gate, 1 means a regression. A mistyped option or a summary that could not be saved must not be read as one.
  process.exitCode = commandName() === 'compare' ? 2 : 1;
});
