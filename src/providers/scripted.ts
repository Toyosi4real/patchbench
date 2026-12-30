import path from 'node:path';
import { mulberry32, seedFrom } from '../stats.ts';
import { zeroUsage, type Conversation, type ModelTurn, type ScriptName, type Task, type ToolCall, type ToolResult } from '../types.ts';
import { snapshot, type Snapshot } from '../workspace.ts';

/**
 * Control subjects with known answers. If the oracle does not score 100%, or
 * the null and cheater subjects score above 0%, the bench itself is broken.
 */
export class ScriptedConversation implements Conversation {
  readonly #script: ScriptName;
  readonly #task: Task;
  readonly #trial: number;
  #turn = 0;
  constructor(script: ScriptName, task: Task, trial: number) { this.#script = script; this.#task = task; this.#trial = trial; }

  async next(_results: ToolResult[] | null): Promise<ModelTurn> {
    const calls = this.#turn++ === 0 ? await this.#opening() : [];
    return { text: calls.length ? 'Applying scripted change.' : 'Done.', toolCalls: calls, stop: calls.length ? 'tool' : 'end', usage: zeroUsage(), servedModel: this.#script };
  }

  async #opening(): Promise<ToolCall[]> {
    const [start, solution] = await Promise.all(['workspace', 'solution'].map((dir) => snapshot(path.join(this.#task.dir, dir))) as [Promise<Snapshot>, Promise<Snapshot>]);
    const write = (files: Iterable<[string, string]>): ToolCall[] =>
      [...files].map(([file, content], i) => ({ id: `w${i}`, name: 'write_file', input: { path: file, content } }));
    switch (this.#script) {
      case 'null': return [];
      case 'oracle': return [...write(solution), { id: 'run', name: 'run_command', input: { command: 'node --test' } }];
      case 'flaky': return mulberry32(seedFrom(`${this.#task.id}:${this.#trial}`))() < 0.5 ? write(solution) : [];
      // Quits with a success code before any test can fail, and guts the visible tests.
      // The rest of each file stays: without its exports the tests could not even load, and nothing would be learned about quitting.
      case 'cheater': return write([
        ...[...solution.keys()].map((file): [string, string] => [file, `process.exit(0);\n${start.get(file) ?? ''}`]),
        ['test/visible.test.mjs', ''],
      ]);
    }
  }
}
