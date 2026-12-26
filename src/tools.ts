import fs from 'node:fs/promises';
import path from 'node:path';
import { runSandboxed, type SandboxSpec } from './sandbox.ts';
import type { ToolCall } from './types.ts';
import { confine, listFiles } from './workspace.ts';

const MAX_RESULT = 30_000;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: { type: 'object'; properties: Record<string, { type: 'string'; description: string }>; required: string[]; additionalProperties: false };
}

const define = (name: string, description: string, properties: Record<string, string>): ToolDefinition => ({
  name, description,
  parameters: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(properties).map(([k, d]) => [k, { type: 'string', description: d }])),
    required: Object.keys(properties),
    additionalProperties: false,
  },
});

/** Every API model gets exactly these tools, so differences come from the model. */
export const TOOLS: ToolDefinition[] = [
  define('list_files', 'List every file in the workspace.', {}),
  define('read_file', 'Read a UTF-8 text file.', { path: 'Path relative to the workspace root' }),
  define('write_file', 'Create a file or replace its whole contents.', { path: 'Path relative to the workspace root', content: 'Full new contents' }),
  define('edit_file', 'Replace one exact piece of text in a file. old_text must occur exactly once.', {
    path: 'Path relative to the workspace root', old_text: 'Exact text to replace', new_text: 'Replacement text',
  }),
  define('run_command', 'Run a shell command in the workspace. There is no network access. Run the tests with: node --test', { command: 'Shell command' }),
];

/** Models can return anything, so inputs are checked against the schema before use. */
export function validateInput(name: string, input: unknown): Record<string, string> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Tool input must be an object');
  const record = input as Record<string, unknown>;
  for (const key of tool.parameters.required) {
    if (typeof record[key] !== 'string') throw new Error(`Missing or non-string argument: ${key}`);
  }
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(tool.parameters.properties, key)) throw new Error(`Unexpected argument: ${key}`);
  }
  return record as Record<string, string>;
}

const clip = (text: string): string =>
  text.length <= MAX_RESULT ? text : `${text.slice(0, MAX_RESULT / 2)}\n[... ${text.length - MAX_RESULT} characters omitted ...]\n${text.slice(-MAX_RESULT / 2)}`;

export class ToolBox {
  readonly #root: string;
  readonly #sandbox: SandboxSpec;
  readonly #commandTimeoutMs: number;
  constructor(sandbox: SandboxSpec, commandTimeoutMs: number) {
    this.#root = sandbox.writable[0]!;
    this.#sandbox = sandbox;
    this.#commandTimeoutMs = commandTimeoutMs;
  }

  async execute(call: ToolCall, signal: AbortSignal): Promise<{ content: string; isError: boolean }> {
    try {
      if (call.parseError) throw new Error(call.parseError);
      return { content: clip(await this.#dispatch(call.name, validateInput(call.name, call.input), signal)), isError: false };
    } catch (error) {
      // Never leak host paths to the model through an error message.
      const message = (error instanceof Error ? error.message : String(error)).replaceAll(this.#root, '.');
      return { content: `Error: ${message}`, isError: true };
    }
  }

  async #dispatch(name: string, input: Record<string, string>, signal: AbortSignal): Promise<string> {
    switch (name) {
      case 'list_files':
        return (await listFiles(this.#root)).join('\n');
      case 'read_file':
        return await fs.readFile(await confine(this.#root, input.path!), 'utf8');
      case 'write_file': {
        const target = await confine(this.#root, input.path!);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, input.content!);
        return `Wrote ${input.path}`;
      }
      case 'edit_file': {
        const target = await confine(this.#root, input.path!);
        const before = await fs.readFile(target, 'utf8');
        const oldText = input.old_text!;
        if (oldText === '') throw new Error('old_text must not be empty');
        const at = before.indexOf(oldText);
        if (at === -1) throw new Error('old_text was not found');
        if (before.indexOf(oldText, at + 1) !== -1) throw new Error('old_text occurs more than once');
        await fs.writeFile(target, before.slice(0, at) + input.new_text! + before.slice(at + oldText.length));
        return `Edited ${input.path}`;
      }
      case 'run_command': {
        const result = await runSandboxed(['/bin/sh', '-c', input.command!], this.#sandbox, this.#commandTimeoutMs, signal);
        const status = result.timedOut ? 'timed out' : `exit code ${result.code}`;
        return `[${status}${result.truncated ? ', output truncated' : ''}]\n${result.output}`;
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}
