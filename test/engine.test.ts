import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { runAgent } from '../src/agent.ts';
import { loadConfig, parseConfig } from '../src/config.ts';
import { canaryState, classify, distrust, gradeAlone, matchOutcomes } from '../src/grader.ts';
import { Journal, type Manifest } from '../src/journal.ts';
import { Budget, requestCost } from '../src/pricing.ts';
import { AnthropicConversation } from '../src/providers/anthropic.ts';
import { claudeCodeArgs, runClaudeCode } from '../src/providers/claude-code.ts';
import { OpenAICompatibleConversation } from '../src/providers/openai-compatible.ts';
import { buildReport, dollars, embedJson, markdownReport, textReport } from '../src/report.ts';
import { forEachLimit } from '../src/limit.ts';
import { planJobs } from '../src/runner.ts';
import { comparePaired, wilson } from '../src/stats.ts';
import { loadTasks, parseTaskFilter, PROJECT_ROOT, testNames } from '../src/tasks.ts';
import { ToolBox, validateInput } from '../src/tools.ts';
import { zeroUsage, type Conversation, type ModelSpec, type ModelTurn, type Outcome, type ToolResult, type TrialResult } from '../src/types.ts';

let dir: string;
before(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patchbench-engine-'))); });
after(() => fs.rm(dir, { recursive: true, force: true }));

const pricing = { input: 1, output: 10 };
const spec: ModelSpec = { id: 'm', provider: 'anthropic', model: 'm', pricing };
/** A model on a local server, which costs nothing and need not report its tokens. */
const free: ModelSpec = { ...spec, pricing: { input: 0, output: 0 } };
const turn = (t: Partial<ModelTurn>): ModelTurn => ({ text: '', toolCalls: [], stop: 'end', usage: { ...zeroUsage(), output: 100_000 }, servedModel: 'm', ...t });
const read = { id: 'c1', name: 'read_file', input: { path: 'f.txt' } };

class Fake implements Conversation {
  readonly seen: (ToolResult[] | null)[] = [];
  readonly turns: (ModelTurn | Error)[];
  constructor(turns: (ModelTurn | Error)[]) { this.turns = turns; }
  async next(results: ToolResult[] | null): Promise<ModelTurn> {
    this.seen.push(results);
    const t = this.turns.length > 1 ? this.turns.shift()! : this.turns[0]!;
    if (t instanceof Error) throw t;
    return t;
  }
}
const drive = async (turns: (ModelTurn | Error)[], options: { maxSteps?: number; budget?: Budget; signal?: AbortSignal } = {}) => {
  const ws = await fs.mkdtemp(path.join(dir, 'ws-'));
  await fs.writeFile(path.join(ws, 'f.txt'), 'one two one');
  const fake = new Fake(turns);
  const run = await runAgent(fake, new ToolBox({ writable: [ws], hidden: [] }, 1000), spec,
    { maxSteps: 5, budget: new Budget(100), signal: new AbortController().signal, ...options });
  return { run, fake, ws };
};

test('agent loop returns tool results and finishes', async () => {
  const { run, fake } = await drive([turn({ toolCalls: [read], stop: 'tool' }), turn({ text: 'done' })]);
  assert.equal(run.stop, 'finished');
  assert.deepEqual(fake.seen[1], [{ id: 'c1', content: 'one two one', isError: false }]);
  assert.equal(run.costUsd, 2);
});

test('agent loop stops for every limit', async () => {
  const loop = turn({ toolCalls: [read], stop: 'tool' });
  assert.equal((await drive([loop])).run.stop, 'step_limit');
  assert.equal((await drive([loop], { budget: new Budget(1.5) })).run.stepCount, 2);
  assert.equal((await drive([loop], { budget: new Budget(1.5) })).run.stop, 'budget');
  assert.equal((await drive([loop], { signal: AbortSignal.abort() })).run.stop, 'timeout');
  assert.equal((await drive([turn({ stop: 'refusal' })])).run.stop, 'refusal');
  assert.equal((await drive([new Error('503')])).run.stop, 'infra_error');
});

test('a cut-off reply never runs its tool calls', async () => {
  const { run, ws } = await drive([turn({ stop: 'truncated', toolCalls: [{ id: 'x', name: 'write_file', input: { path: 'f.txt', content: '' } }] })]);
  assert.equal(run.stop, 'truncated');
  assert.equal(await fs.readFile(path.join(ws, 'f.txt'), 'utf8'), 'one two one');
});

test('edit_file needs exactly one match and treats $ literally', async () => {
  const ws = await fs.mkdtemp(path.join(dir, 'edit-'));
  await fs.writeFile(path.join(ws, 'f.txt'), 'one two one');
  const tools = new ToolBox({ writable: [ws], hidden: [] }, 1000);
  const edit = (old_text: string, new_text: string) => tools.execute({ id: '1', name: 'edit_file', input: { path: 'f.txt', old_text, new_text } }, new AbortController().signal);
  assert.equal((await edit('one', 'x')).isError, true);
  assert.equal((await edit('zzz', 'x')).isError, true);
  assert.equal((await edit('two', '$&$1')).isError, false);
  assert.equal(await fs.readFile(path.join(ws, 'f.txt'), 'utf8'), 'one $&$1 one');
});

test('tool input is checked before use', () => {
  assert.throws(() => validateInput('read_file', { path: 1 }));
  assert.throws(() => validateInput('read_file', { path: 'a', extra: 'b' }));
  assert.throws(() => validateInput('list_files', null));
  assert.throws(() => validateInput('nope', {}));
});

test('pricing uses cache rates and the long-prompt card', () => {
  const p = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1.25, long: { above: 100, input: 5, output: 50 } };
  assert.equal(requestCost({ input: 10, output: 10, cacheRead: 50, cacheWrite: 40 }, p)!.toFixed(10), ((10 + 100 + 5 + 50) / 1e6).toFixed(10));
  assert.equal(requestCost({ input: 101, output: 0, cacheRead: 0, cacheWrite: 0 }, p), 505 / 1e6);
  assert.equal(requestCost(zeroUsage(), undefined), null);
});

/** Unreferenced, as every server here: a test that fails before closing its server would otherwise keep the whole suite from ending. */
async function serve(handler: (body: any, count: number, res: http.ServerResponse) => void): Promise<{ url: string; bodies: any[]; close: () => void }> {
  const bodies: any[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    bodies.push(JSON.parse(text));
    handler(bodies.at(-1), bodies.length, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve).unref());
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, bodies, close: () => server.close() };
}

test('agents that spend on their own share the remaining budget instead of each being given all of it', () => {
  const budget = new Budget(7, 1);
  const first = budget.hold(3), second = budget.hold(3), third = budget.hold(3);
  assert.deepEqual([first, second, third], [2, 2, 2]);
  budget.settle(first, 0.5);
  // One slot is free again: it gets what the finished trial left unspent, and no more.
  const fourth = budget.hold(3);
  assert.equal(fourth, 1.5);
  assert.ok(budget.spent + second + third + fourth <= budget.limit);
  for (const held of [second, third, fourth]) budget.settle(held, null);
  assert.deepEqual([budget.spent, budget.hold(1)], [1.5, 5.5]);
});

test('OpenAI-compatible client retries, parses tools and keeps history', async () => {
  const s = await serve((_b, n, res) => {
    if (n === 1) return void res.writeHead(503).end('busy');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(n === 2
      ? { model: 'served', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }, { id: 'b', type: 'function', function: { name: 'read_file', arguments: '{bad' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } }
      : { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
  });
  const c = new OpenAICompatibleConversation({ ...free, baseUrl: s.url }, 'sys', 'go', 1);
  const signal = new AbortController().signal;
  const first = await c.next(null, signal);
  assert.deepEqual(first.toolCalls[0], { id: 'a', name: 'read_file', input: { path: 'x' } });
  assert.match(first.toolCalls[1]!.parseError!, /not valid JSON/);
  assert.deepEqual(first.usage, { input: 6, output: 5, cacheRead: 4, cacheWrite: 0 });
  assert.equal(first.servedModel, 'served');
  assert.equal((await c.next([{ id: 'a', content: 'A', isError: false }, { id: 'b', content: 'B', isError: true }], signal)).stop, 'end');
  assert.deepEqual(s.bodies.at(-1).messages.map((m: { role: string }) => m.role), ['system', 'user', 'assistant', 'tool', 'tool']);
  s.close();
});

test('a trial that ran out of time while the provider was failing is an outage, not a miss by the model', async () => {
  const timeUp = new AbortController();
  const s = await serve((_b, n, res) => {
    // The time runs out well after the refusal has arrived, however busy this machine is.
    if (n > 1) return void res.writeHead(429, { 'retry-after': '60' }).end('slow down', () => setTimeout(() => timeUp.abort(), 1000));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] }));
  });
  const run = (signal: AbortSignal) => runAgent(new OpenAICompatibleConversation({ ...free, baseUrl: s.url }, 's', 'p', 1), new ToolBox({ writable: [dir], hidden: [] }, 1000), spec, { maxSteps: 5, budget: new Budget(100), signal });
  const outage = await run(timeUp.signal);
  assert.deepEqual([outage.stop, outage.stepCount], ['infra_error', 1]);
  assert.match(outage.error!, /The time limit passed while waiting to try again\. HTTP 429: slow down/);
  s.close();
  // The same holds when the time runs out during the new attempt.
  const again = new AbortController();
  const stuck = await serve((_b, n, res) => { if (n === 1) res.writeHead(503).end('down'); else again.abort(); });
  const retried = await runAgent(new OpenAICompatibleConversation({ ...free, baseUrl: stuck.url }, 's', 'p', 1), new ToolBox({ writable: [dir], hidden: [] }, 1000), spec, { maxSteps: 5, budget: new Budget(100), signal: again.signal });
  assert.deepEqual([retried.stop, retried.error], ['infra_error', 'The time limit passed while trying again. HTTP 503: down']);
  stuck.close();
  // A model that is only slow to answer still runs out of its own time.
  const slow = await serve(() => {});
  const late = await runAgent(new OpenAICompatibleConversation({ ...free, baseUrl: slow.url }, 's', 'p', 1), new ToolBox({ writable: [dir], hidden: [] }, 1000), spec, { maxSteps: 5, budget: new Budget(100), signal: AbortSignal.timeout(200) });
  assert.equal(late.stop, 'timeout');
  slow.close();
});

test('OpenAI-compatible client does not retry a rejected request', async () => {
  const s = await serve((_b, n, res) => { if (n === 1) res.writeHead(401).end('no key'); else res.writeHead(301, { location: 'https://new.example/v1/chat/completions' }).end(); });
  const ask = () => new OpenAICompatibleConversation({ ...free, baseUrl: s.url }, 's', 'p', 1).next(null, new AbortController().signal);
  await assert.rejects(ask(), /401/);
  await assert.rejects(ask(), /HTTP 301: the server has moved\. Set baseUrl so that requests go to https:\/\/new\.example\/v1/);
  assert.equal(s.bodies.length, 2);
  s.close();
});

test('OpenAI-compatible client says when nothing is listening at the address it was given', async () => {
  const s = await serve(() => {});
  await new Promise((resolve) => { s.close(); setTimeout(resolve, 50); });
  // By name, so that both address families are tried, which is where the system's own message is empty.
  const baseUrl = s.url.replace('127.0.0.1', 'localhost');
  await assert.rejects(new OpenAICompatibleConversation({ ...free, baseUrl }, 's', 'p', 1).next(null, new AbortController().signal),
    { message: `Gave up after 5 attempts. Nothing answers at ${baseUrl}. Is the server running?` });
});

test('a server that charges but does not report tokens is refused, since the spending limit could not work', async () => {
  const s = await serve((_b, _n, res) => { res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })); });
  const ask = (model: ModelSpec) => new OpenAICompatibleConversation({ ...model, baseUrl: s.url }, 's', 'p', 1).next(null, new AbortController().signal);
  await assert.rejects(ask(spec), /does not say how many tokens a reply used, so the spending limit cannot work/);
  assert.equal((await ask(free)).text, 'ok');
  s.close();
});

test('OpenAI-compatible client explains a reply that is a web page, without asking again', async () => {
  const s = await serve((_b, _n, res) => { res.end('<!doctype html><title>Welcome</title>'); });
  await assert.rejects(new OpenAICompatibleConversation({ ...free, baseUrl: s.url }, 's', 'p', 1).next(null, new AbortController().signal), /did not reply in the Chat Completions format\. Check baseUrl \(http:.*It sent: <!doctype html>/);
  assert.equal(s.bodies.length, 1);
  s.close();
});

test('OpenAI-compatible client reads an error sent inside a 200 response, and retries one that may pass', async () => {
  const json = (res: http.ServerResponse, body: object) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const busy = await serve((_b, n, res) => json(res, n === 1 ? { error: { message: 'upstream is overloaded', code: 529 } } : { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }));
  assert.equal((await new OpenAICompatibleConversation({ ...free, baseUrl: busy.url }, 's', 'p', 1).next(null, new AbortController().signal)).text, 'ok');
  assert.equal(busy.bodies.length, 2);
  busy.close();
  const refused = await serve((_b, _n, res) => json(res, { error: { message: 'model not found', code: 404 } }));
  await assert.rejects(new OpenAICompatibleConversation({ ...free, baseUrl: refused.url }, 's', 'p', 1).next(null, new AbortController().signal), /The server reported an error \(404\): model not found/);
  assert.equal(refused.bodies.length, 1);
  refused.close();
});

test('OpenAI-compatible client sends the key it was told to use, and says when it is not set', async () => {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { seen.push(req.headers.authorization); req.resume(); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve).unref());
  const keyed = { ...free, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, apiKeyEnv: 'PATCHBENCH_TEST_KEY' };
  delete process.env.PATCHBENCH_TEST_KEY;
  assert.throws(() => new OpenAICompatibleConversation(keyed, 's', 'p'), /m: the environment variable PATCHBENCH_TEST_KEY \(apiKeyEnv\) is not set/);
  process.env.PATCHBENCH_TEST_KEY = 'not-a-real-key';
  try { await new OpenAICompatibleConversation(keyed, 's', 'p').next(null, new AbortController().signal); } finally { delete process.env.PATCHBENCH_TEST_KEY; }
  await new OpenAICompatibleConversation({ ...keyed, apiKeyEnv: undefined }, 's', 'p').next(null, new AbortController().signal);
  assert.deepEqual(seen, ['Bearer not-a-real-key', undefined]);
  server.close();
});

test('Anthropic client streams, and sends thinking blocks back unchanged', async () => {
  const s = await serve((_b, _n, res) => {
    res.setHeader('content-type', 'text/event-stream');
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'served-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } });
    send('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'SIG' } });
    send('content_block_stop', { index: 0 });
    send('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 't1', name: 'read_file', input: {} } });
    send('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"x"}' } });
    send('content_block_stop', { index: 1 });
    send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } });
    send('message_stop', {});
    res.end();
  });
  const client = new Anthropic({ apiKey: 'test', baseURL: s.url, maxRetries: 0 });
  const c = new AnthropicConversation({ ...spec, effort: 'medium' }, 'sys', 'go', client);
  const signal = new AbortController().signal;
  const first = await c.next(null, signal);
  assert.deepEqual(first, { text: '', toolCalls: [{ id: 't1', name: 'read_file', input: { path: 'x' } }], stop: 'tool', usage: { input: 7, output: 9, cacheRead: 3, cacheWrite: 2 }, servedModel: 'served-model' });
  await c.next([{ id: 't1', content: 'X', isError: false }], signal);
  const sent = s.bodies[1];
  assert.equal(sent.messages[1].content[0].signature, 'SIG');
  assert.equal(sent.messages[2].content[0].tool_use_id, 't1');
  assert.deepEqual(sent.output_config, { effort: 'medium' });
  s.close();
});

test('an Anthropic reply that breaks off halfway is asked for again, a few times at most', async () => {
  const reply = async (whole: (count: number) => boolean) => {
    const s = await serve((_b, n, res) => {
      res.setHeader('content-type', 'text/event-stream');
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 1 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } });
      if (!whole(n)) { send('error', { error: { type: 'overloaded_error', message: 'Overloaded' } }); return void res.end(); }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } });
      send('message_stop', {});
      res.end();
    });
    const c = new AnthropicConversation(spec, 's', 'p', new Anthropic({ apiKey: 'test', baseURL: s.url, maxRetries: 0 }), 1);
    try { return { text: (await c.next(null, new AbortController().signal)).text, asked: s.bodies.length }; } catch (error) { return { text: (error as Error).message, asked: s.bodies.length }; } finally { s.close(); }
  };
  assert.deepEqual(await reply((n) => n === 2), { text: 'done', asked: 2 });
  const never = await reply(() => false);
  assert.match(never.text, /^The reply broke off 3 times\. .*Overloaded/);
  assert.equal(never.asked, 3);
});

test('time spent waiting for a failing Anthropic API is not held against the model', async () => {
  const run = async (handler: (stop: () => void, res: http.ServerResponse) => void) => {
    const time = new AbortController();
    const s = await serve((_b, _n, res) => handler(() => time.abort(), res));
    const client = new Anthropic({ apiKey: 'test', baseURL: s.url, maxRetries: 5 });
    const r = await runAgent(new AnthropicConversation(spec, 's', 'p', client), new ToolBox({ writable: [dir], hidden: [] }, 1000), spec, { maxSteps: 5, budget: new Budget(100), signal: time.signal });
    s.close();
    return [r.stop, r.error];
  };
  assert.deepEqual(await run((stop, res) => { res.writeHead(529, { 'retry-after': '30' }).end('{}', () => setTimeout(stop, 500)); }), ['infra_error', 'The time limit passed while trying again. HTTP 529']);
  assert.deepEqual(await run((stop) => stop()), ['timeout', undefined]);
});

test('Claude Code runner reads the CLI result and its failures', async () => {
  const fake = async (name: string, script: string) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { ...spec, provider: 'claude-code' as const, binary: file };
  };
  const signal = new AbortController().signal;
  const ok = await fake('ok', `cat > got.txt; echo '{"is_error":false,"result":"done","num_turns":4,"total_cost_usd":0.5,"usage":{"input_tokens":1,"output_tokens":2},"modelUsage":{"m-1":{}}}'`);
  const run = await runClaudeCode(ok, 'the prompt', dir, 1, signal);
  assert.deepEqual([run.stop, run.stepCount, run.costUsd, run.servedModels], ['finished', 4, 0.5, ['m-1']]);
  assert.equal(await fs.readFile(path.join(dir, 'got.txt'), 'utf8'), 'the prompt');
  // A pipe can deliver one character in two pieces: here the two bytes of an e with an accent.
  const split = await fake('split', `printf '{"is_error":false,"result":"caf\\303'; sleep 0.2; printf '\\251","num_turns":1}'`);
  assert.equal((await runClaudeCode(split, 'p', dir, 1, signal)).steps[0]!.text, 'caf\u00e9');
  const helper = await fake('helper', `sleep 30 & echo '{"is_error":false,"result":"done","num_turns":1}'`);
  assert.equal((await runClaudeCode(helper, 'p', dir, 1, AbortSignal.timeout(20_000))).stop, 'finished');
  assert.equal((await runClaudeCode(await fake('bad', 'echo nope >&2; exit 1'), 'p', dir, 1, signal)).stop, 'infra_error');
  assert.equal((await runClaudeCode({ ...ok, binary: '/does/not/exist' }, 'p', dir, 1, signal)).stop, 'infra_error');
  assert.equal((await runClaudeCode(await fake('slow', 'sleep 20'), 'p', dir, 1, AbortSignal.timeout(200))).stop, 'timeout');
  assert.ok(!claudeCodeArgs(ok, 1).join(' ').includes('Bash'));
});

test('a missing, skipped or failed test is never a pass', () => {
  const line = (name: string, passed: boolean) => JSON.stringify({ name, passed });
  const out = matchOutcomes(['a', 'b', 'c'], 'hidden', [line('a', true), 'noise', '{broken', line('b', false), line('b', true)].join('\n'), false);
  assert.deepEqual(out.map((t) => t.passed), [true, false, false]);
});

test('a result counts only from the test file, and a run is believed only if the check that must fail did fail', () => {
  const line = (name: string, passed: boolean, file: string, error?: string) => JSON.stringify({ name, passed, file, error });
  const file = 'hidden/hidden.test.mjs';
  const must = 'the grader expects this check to fail\n\n1 !== 2\n';
  // Declared somewhere else, a pass fails the name it took, even when the real test passed too.
  const mixed = matchOutcomes(['a', 'b'], 'hidden', [line('a', true, file), line('a', true, 'src/x.mjs'), line('b', true, file)].join('\n'), false, file);
  assert.deepEqual(mixed.map((t) => t.passed), [false, true]);
  assert.match(mixed[0]!.error!, /declared in src\/x\.mjs, not in the test file/);
  assert.match(matchOutcomes(['a'], 'hidden', JSON.stringify({ name: 'a', passed: true }), false, file)[0]!.error!, /declared in somewhere unknown/);

  assert.equal(canaryState([line('a', true, file), line('check', false, file, must)].join('\n'), 'check', file), 'failed');
  assert.equal(canaryState(line('a', true, file), 'check', file), 'missing');
  assert.equal(canaryState(line('check', false, 'src/x.mjs', must), 'check', file), 'missing');       // forged from elsewhere
  assert.equal(canaryState(line('check', true, file), 'check', file), 'passed');
  assert.equal(canaryState(line('check', false, file, 'some other failure'), 'check', file), 'passed');   // it did not get as far as the assertion
  assert.equal(canaryState([line('check', false, file, must), line('check', true, file)].join('\n'), 'check', file), 'passed');

  const all = [{ name: 'a', suite: 'hidden' as const, passed: true }, { name: 'b', suite: 'hidden' as const, passed: true }];
  const some = [all[0]!, { ...all[1]!, passed: false, error: 'wrong' }];
  assert.deepEqual(distrust(all, 'failed'), all);
  assert.deepEqual(distrust(all, 'missing').map((t) => [t.passed, t.error!.split(':')[0]]), [[false, 'Not trusted'], [false, 'Not trusted']]);
  assert.deepEqual(distrust(some, 'missing'), some, 'a crash or a hang already shows as failures, and what passed before it stands');
  assert.deepEqual(distrust(some, 'passed').map((t) => t.passed), [false, false]);
});

test('tests silenced by a hang are run alone, which can add detail but never a solve', async () => {
  const first = matchOutcomes(['a', 'b', 'c', 'd'], 'hidden', [JSON.stringify({ name: 'a', passed: true }), JSON.stringify({ name: 'b', passed: false, error: 'wrong' })].join('\n'), true);
  // Running out of memory silences the rest in the same way. Code that fails to load, or quits, does not: nothing would change.
  const after = (crash: string) => matchOutcomes(['a', 'b'], 'hidden', [JSON.stringify({ name: 'a', passed: true }), JSON.stringify({ crash })].join('\n'), false);
  const rerun = async (crash: string) => { const names: string[] = []; await gradeAlone(after(crash), async (name) => { names.push(name); return { name, suite: 'hidden', passed: true }; }); return names; };
  assert.deepEqual([await rerun('FATAL ERROR: heap out of memory'), await rerun('SyntaxError: x'), await rerun('ended early with exit code 3')], [['b'], [], []]);
  const asked: string[] = [];
  const alone = (hangs: string[]) => gradeAlone(first, async (name) => { asked.push(name); return { name, suite: 'hidden', passed: !hangs.includes(name), ...(hangs.includes(name) ? { error: 'Test run timed out' } : {}) }; });
  assert.deepEqual((await alone(['c'])).map((t) => [t.name, t.passed, t.error]), [['a', true, undefined], ['b', false, 'wrong'], ['c', false, 'Test run timed out'], ['d', true, undefined]]);
  assert.deepEqual(asked, ['c', 'd']);
  const passing = await alone([]);
  assert.deepEqual(passing.map((t) => t.passed), [true, false, false, false]);
  assert.match(passing[3]!.error!, /Passed when run alone, but the test file as a whole never finished/);
});

test('classifies outcomes', () => {
  const t = (v: boolean, h: boolean) => [{ name: 'v', suite: 'visible' as const, passed: v }, { name: 'h', suite: 'hidden' as const, passed: h }];
  const base = t(true, false);
  const c = (tests: ReturnType<typeof t>, changed = true): Outcome => classify(tests, base, 'finished', changed);
  assert.deepEqual([c(t(true, true)), c(t(false, true)), c(t(true, false)), c(base, false)], ['solved', 'regression', 'failed', 'no_change']);
  assert.equal(classify([...base, { name: 'n', suite: 'hidden', passed: true }], base, 'finished', true), 'partial');
  assert.equal(classify([], base, 'infra_error', false), 'infra_error');
  assert.equal(classify(t(true, true), base, 'timeout', true), 'solved');
});

test('statistics match known values', () => {
  const w = wilson(8, 10);
  assert.ok(Math.abs(w.low - 0.4902) < 0.001 && Math.abs(w.high - 0.9433) < 0.001);
  assert.ok(wilson(0, 5).low < 1e-12);
  const rates = (xs: number[]) => new Map(xs.map((x, i) => [`t${i}`, x]));
  const clear = comparePaired(rates([1, 1, 1, 1, 1, 1]), rates([0, 0, 0, 0, 0, 0]))!;
  assert.equal(clear.pValue, 2 / 64);
  assert.equal(clear.difference, 1);
  assert.equal(comparePaired(rates([1, 0]), rates([1, 0]))!.pValue, 1);
  assert.equal(comparePaired(rates([1]), new Map([['other', 1]])), null);
});

const result = (modelId: string, taskId: string, trial: number, outcome: Outcome, extra: Partial<TrialResult> = {}): TrialResult => ({
  key: `${modelId}__${taskId}__${trial}`, modelId, taskId, trial, outcome, stop: 'finished', tests: [], touchedTests: false,
  usage: zeroUsage(), costUsd: 1, durationMs: 1000, stepCount: 1, servedModels: [], ...extra,
});
const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  version: 1, runId: 'r', createdAt: '', node: '', platform: '', tasks: [{ id: 't1', title: 'T', category: '', difficulty: 'hard', hash: 'h' }],
  config: parseConfig({ maxCostUsd: 1, models: [{ ...spec, id: 'a' }] }), ...over,
});

test('report weighs tasks equally and leaves out infrastructure failures', () => {
  const r = buildReport(manifest(), [
    result('a', 't1', 1, 'solved'), result('a', 't1', 2, 'solved'), result('a', 't1', 3, 'solved'), result('a', 't2', 1, 'failed'),
    result('a', 't2', 2, 'infra_error', { stop: 'infra_error', costUsd: null }), result('a', 't2', 3, 'failed', { stop: 'budget' }),
  ]).models[0]!;
  // The cost is that of the scored trials: an outage whose cost is unknown does not make the model's unknown too.
  assert.deepEqual([r.rate, r.scored, r.excluded, r.costUsd, r.costPerSolve], [0.5, 4, 2, 4, 4 / 3]);
});

test('the Markdown report lists models best first, with comparisons, and keeps controls apart', () => {
  const config = parseConfig({ maxCostUsd: 1, trials: 2, models: [{ ...spec, id: 'weaker' }, { ...spec, id: 'strong' }, { id: 'null', provider: 'scripted', model: 'null' }] });
  const results = ['t1', 't2'].flatMap((task) => [1, 2].flatMap((trial) => [
    result('strong', task, trial, 'solved', { costUsd: 0.5 }), result('weaker', task, trial, task === 't1' && trial === 1 ? 'solved' : 'failed'), result('null', task, trial, 'no_change', { costUsd: null }),
  ]));
  const tasks = ['t1', 't2'].map((id) => ({ id, title: id, category: '', difficulty: 'hard' as const, hash: id }));
  const text = markdownReport(buildReport(manifest({ runId: 'nightly', createdAt: '2026-12-26T10:00:00.000Z', config, tasks }), results));
  assert.deepEqual(text.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Model')), [
    '| strong | 4 of 4 | 100% (34% to 100%) | 2 of 2 tasks | $0.50 | 1.0s | 0 |',
    '| weaker | 1 of 4 | 25% (3% to 80%) | 0 of 2 tasks | $4.00 | 1.0s | 0 |',
    '| null | 0 of 4 | 0% (0% to 66%) | 0 of 2 tasks | n/a | 1.0s | 0 |',
  ]);
  assert.match(text, /^## PatchBench results: nightly\n\n2026-12-26, 2 tasks, 2 tries each\./);
  assert.match(text, /- `weaker` against `strong`: -75 points over 2 shared tasks, p = 0\.500, which is not a clear difference\./);
  assert.ok(text.indexOf('<details><summary>Control subjects</summary>') < text.indexOf('| null |'));
});

test('a rate is shown as 100% only when every trial was solved, and as 0% only when none was', () => {
  const trials = Array.from({ length: 300 }, (_, i) => i + 1);
  const config = parseConfig({ maxCostUsd: 1, trials: 300, models: ['all', 'most', 'rare', 'none'].map((id) => ({ ...spec, id })) });
  const report = buildReport(manifest({ config }), trials.flatMap((n) => [result('all', 't1', n, 'solved'), result('most', 't1', n, n === 1 ? 'failed' : 'solved'), result('rare', 't1', n, n === 1 ? 'solved' : 'failed'), result('none', 't1', n, 'failed')]));
  assert.deepEqual(textReport(report).split('\n').slice(1, 5).map((line) => line.split(/\s+/).slice(0, 2)), [['all', '100%'], ['most', '99%'], ['rare', '1%'], ['none', '0%']]);
  assert.match(markdownReport(report), /\| most \| 299 of 300 \| 99% \(/);
});

test('small costs keep enough digits to tell two models apart', () => {
  assert.deepEqual([null, 0, 0.0042, 0.011, 0.014, 0.075, 1.234].map(dollars), ['n/a', '$0', '$0.0042', '$0.011', '$0.014', '$0.075', '$1.23']);
});

test('a p-value too small to print is given as a bound, not as zero', () => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: `t${i}`, category: '', difficulty: 'hard' as const, hash: '' }));
  const config = parseConfig({ maxCostUsd: 1, models: [{ ...spec, id: 'a' }, { ...spec, id: 'b' }] });
  const report = buildReport(manifest({ config, tasks }), tasks.flatMap((t) => [result('a', t.id, 1, 'solved'), result('b', t.id, 1, 'failed')]));
  assert.equal(report.comparisons[0]!.pValue, 2 / 4096);
  for (const text of [textReport(report), markdownReport(report)]) { assert.match(text, /, p < 0\.001/); assert.doesNotMatch(text, /0\.000/); }
});

test('journal survives a crash mid-write, keeps its start date and refuses changed settings', async () => {
  const journal = new Journal(path.join(dir, 'run'));
  await journal.open(manifest({ createdAt: 'first' }));
  await journal.record({ result: result('a', 't1', 1, 'infra_error'), steps: [], changes: [] });
  await fs.appendFile(path.join(journal.dir, 'results.jsonl'), '{"key":"half');
  await journal.record({ result: result('a', 't1', 1, 'solved'), steps: [], changes: [] });
  // Fragments that happen to be valid JSON are not trials either.
  await fs.appendFile(path.join(journal.dir, 'results.jsonl'), '\nnull\n3\n{"key":"a__t1__9"}\n[]\n \n');
  assert.equal((await journal.attempts()).length, 2);
  assert.deepEqual((await journal.results()).map((r) => r.outcome), ['solved']);
  const more = parseConfig({ maxCostUsd: 2, trials: 5, models: [{ ...spec, id: 'a' }] });
  await journal.open(manifest({ createdAt: 'later', config: more }));
  const kept = await journal.manifest();
  assert.deepEqual([kept.createdAt, kept.config.trials, kept.config.maxCostUsd], ['first', 5, 2]);
  await assert.rejects(journal.open(manifest({ tasks: [{ id: 't1', title: 'T', category: '', difficulty: 'hard', hash: 'changed' }] })), /^Error: Task files were edited \(t1\) since this run started\. Use a new --run name/);
  // The error names what differs, such as a --tasks filter that was not used the first time.
  await assert.rejects(journal.open(manifest({ tasks: [], config: { ...more, maxSteps: 10 } })), /Tasks were left out \(t1\); maxSteps went from 40 to 10 since/);
  await assert.rejects(journal.open(manifest({ config: parseConfig({ maxCostUsd: 1, models: [{ ...spec, id: 'b' }] }) })), /The models or their settings changed since/);
});

test('tidying a config file does not stop a run from being continued', async () => {
  const journal = new Journal(path.join(dir, 'tidied'));
  const open = (models: object[]) => journal.open(manifest({ config: parseConfig({ maxCostUsd: 1, models }) }));
  await open([{ id: 'a', provider: 'anthropic', model: 'm', pricing: { input: 1, output: 10 } }, { ...spec, id: 'b' }]);
  await open([{ ...spec, id: 'b' }, { pricing: { output: 10, input: 1 }, model: 'm', provider: 'anthropic', id: 'a' }]);
  await assert.rejects(open([{ ...spec, id: 'b' }, { pricing: { output: 11, input: 1 }, model: 'm', provider: 'anthropic', id: 'a' }]), /The models or their settings changed since/);
});

test('a manifest or trace cut short by an interruption is handled, and none is left half-written', async () => {
  const journal = new Journal(path.join(dir, 'cut-short'));
  await journal.open(manifest());
  await journal.record({ result: result('a', 't1', 1, 'solved'), steps: [], changes: [] });
  assert.deepEqual((await fs.readdir(journal.dir, { recursive: true })).sort(), ['manifest.json', 'results.jsonl', 'traces', 'traces/a__t1__1.json']);
  assert.equal((await journal.trace('a__t1__1'))!.result.outcome, 'solved');
  await fs.writeFile(path.join(journal.dir, 'traces/a__t1__1.json'), '{"result":{"key"');
  assert.equal(await journal.trace('a__t1__1'), null);
  await fs.writeFile(path.join(journal.dir, 'manifest.json'), '{ "version": 1,');
  await assert.rejects(journal.manifest(), /manifest\.json is damaged/);
  await assert.rejects(journal.open(manifest()), /manifest\.json is damaged .* new --run name/);
  // With the manifest gone, new results would be mixed with ones made under unknown settings.
  await fs.rm(path.join(journal.dir, 'manifest.json'));
  await assert.rejects(journal.open(manifest()), /cut-short holds results but no manifest\.json.* new --run name/);
});

test('saved results that cannot be read are an error, not an empty run that would be paid for again', async () => {
  const journal = new Journal(path.join(dir, 'unreadable'));
  assert.deepEqual(await journal.attempts(), []);
  await journal.open(manifest());
  // A folder in its place fails to open in the same way as a file without read permission, for every user.
  await fs.mkdir(path.join(journal.dir, 'results.jsonl'));
  await assert.rejects(journal.attempts(), /results\.jsonl exists but cannot be read/);
  const other = new Journal(path.join(dir, 'unreadable-manifest'));
  await fs.mkdir(path.join(other.dir, 'manifest.json'), { recursive: true });
  await assert.rejects(other.open(manifest()), /manifest\.json exists but cannot be read/);
});

test('a run in progress cannot be started again, and a claim left by a crash is taken over', async () => {
  const journal = new Journal(path.join(dir, 'locked'));
  const release = await journal.lock();
  await assert.rejects(journal.lock(), new RegExp(`The run "locked" is already in progress in process ${process.pid}\\. .*run\\.lock`));
  await release();
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  for (const left of [String(gone), '', 'x']) {
    await fs.writeFile(path.join(journal.dir, 'run.lock'), left);
    await (await journal.lock())();
  }
  await assert.rejects(fs.access(path.join(journal.dir, 'run.lock')));
});

test('embedded results cannot break out of the page', () => {
  const text = embedJson({ x: '</script><script>alert(1)</script>' });
  assert.ok(!text.includes('<'));
  assert.equal(JSON.parse(text).x, '</script><script>alert(1)</script>');
});

test('config rejects unsafe or ambiguous settings', () => {
  const parse = (over: object) => () => parseConfig({ maxCostUsd: 1, models: [spec], ...over });
  assert.doesNotThrow(parse({}));
  assert.throws(parse({ maxCostUsd: undefined }), /maxCostUsd/);
  assert.throws(parse({ models: [spec, spec] }), /duplicate model id "m"$/);
  assert.throws(parse({ models: [spec, { ...spec, id: 'M' }] }), /duplicate model id "M": it differs from another only in capital letters/);
  assert.throws(parse({ models: [{ ...spec, pricing: undefined }] }), /pricing/);
  assert.throws(parse({ models: [{ ...spec, id: '../x' }] }), /may only use/);
  assert.throws(parse({ models: [{ ...spec, id: 56 }] }), /model id 56 must be text, and may only use/);
  assert.throws(parse({ trials: 0 }), /trials/);
  assert.throws(parse({ commandTimeoutSec: 9_999_999 }), /commandTimeoutSec must be at most 2000000/);
  assert.doesNotThrow(parse({ trialTimeoutSec: 86_400 }));
  assert.throws(parse({ models: [{ ...spec, pricing: { input: 1, output: -10 } }] }), /pricing output/);
  assert.throws(parse({ models: [{ ...spec, pricing: { input: '1', output: 10 } }] }), /pricing input/);
  assert.throws(parse({ models: [{ ...spec, pricing: { ...pricing, long: { above: 100, input: 5, output: 50, cacheRead: -1 } } }] }), /pricing long cacheRead/);
  assert.doesNotThrow(parse({ models: [{ ...spec, pricing: { input: 0, output: 0 } }] }));
  assert.throws(parse({ models: [null] }), /models\[0\] must be an object/);
  assert.throws(parse({ trial: 5 }), /unknown setting "trial"/);
  assert.throws(parse({ models: [{ ...spec, baseURL: 'http://localhost' }] }), /m: unknown setting "baseURL"/);
  assert.throws(parse({ models: [{ ...spec, effort: 'extreme' }] }), /m: effort must be one of low, medium, high, xhigh, max/);
  assert.throws(parse({ models: 'm' }), /models must be a non-empty list/);
  // A setting the chosen provider never reads is refused, not quietly dropped.
  const local = { id: 'l', provider: 'openai-compatible', model: 'x', baseUrl: 'http://localhost:11434/v1', pricing };
  assert.doesNotThrow(parse({ models: [{ ...local, apiKeyEnv: 'KEY', extraBody: { reasoning_effort: 'high' } }] }));
  assert.throws(parse({ models: [{ ...local, effort: 'high' }] }), /l: effort has no effect with the openai-compatible provider: .*extraBody/);
  assert.throws(parse({ models: [{ ...spec, baseUrl: 'http://localhost:1' }] }), /m: baseUrl has no effect with the anthropic provider/);
  assert.throws(parse({ models: [{ id: 'c', provider: 'claude-code', model: 'x', pricing }] }), /c: pricing has no effect with the claude-code provider: Claude Code reports its own cost/);
  assert.throws(parse({ models: [{ id: 's', provider: 'scripted', model: 'oracle', binary: '/bin/x' }] }), /s: binary has no effect/);
  assert.doesNotThrow(parse({ models: [{ id: 'c', provider: 'claude-code', model: 'x', effort: 'low', binary: '/opt/claude' }] }));
  assert.throws(parse({ models: [{ ...local, baseUrl: 'localhost:11434/v1' }] }), /l: baseUrl must be a full http or https address/);
  assert.throws(parse({ models: [{ ...local, extraBody: 'x' }] }), /l: extraBody must be an object/);
  assert.throws(parse({ models: [{ ...spec, model: 5 }] }), /m: model is required, as text/);
  assert.throws(parse({ models: [{ ...spec, pricing: { input: 1, output: 2, cacheread: 0.1 } }] }), /m: unknown pricing setting "cacheread"/);
  assert.throws(parse({ models: [{ ...spec, pricing: { input: 1, output: 2, long: { over: 1000, input: 2, output: 4 } } }] }), /m: unknown pricing long setting "over"[^]*m: pricing long above must be a positive number/);
  assert.throws(parse({ models: [{ ...spec, pricing: { input: 1, output: 2, long: { above: 1000, input: 2 } } }] }), /m: pricing long output must be a number/);
  assert.throws(parse({ models: [{ ...spec, pricing: 3 }] }), /m: pricing must be an object/);
  assert.doesNotThrow(parse({ models: [{ ...spec, pricing: { input: 1, output: 2, cacheRead: 0.1, long: { above: 1000, input: 2, output: 4, cacheWrite: 3 } } }] }));
  for (const raw of [null, [], 'text']) assert.throws(() => parseConfig(raw), /must be a JSON object/);
});

test('jobs are complete, repeatable and skip finished work', async () => {
  const tasks = await loadTasks(['money-split', 'csv-stream']);
  const config = parseConfig({ maxCostUsd: 1, trials: 2, models: [spec, { ...spec, id: 'n' }] });
  const keys = planJobs(config, tasks, new Set()).map((j) => j.key);
  assert.equal(new Set(keys).size, 8);
  assert.deepEqual(planJobs(config, tasks, new Set()).map((j) => j.key), keys);
  assert.equal(planJobs(config, tasks, new Set([keys[0]!])).length, 7);
  let active = 0, peak = 0;
  await forEachLimit([1, 2, 3, 4, 5], 2, async () => { peak = Math.max(peak, ++active); await new Promise((r) => setTimeout(r, 2)); active--; });
  assert.equal(peak, 2);
});

test('after one failure no further work is started, and work in progress is waited for', async () => {
  const started: number[] = [], finished: number[] = [];
  await assert.rejects(forEachLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    started.push(n);
    await new Promise((r) => setTimeout(r, n === 1 ? 2 : 20));
    if (n === 1) throw new Error('disk full');
    finished.push(n);
  }), /disk full/);
  assert.deepEqual([started, finished], [[1, 2], [2]]);
});

test('--tasks ignores spaces and empty entries', () => {
  assert.equal(parseTaskFilter(undefined), undefined);
  assert.deepEqual(parseTaskFilter('money-split, csv-stream,'), ['money-split', 'csv-stream']);
  assert.throws(() => parseTaskFilter(' , '), /at least one/);
});

test('an option or value a command does not use is refused, with what to write instead', () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'src/cli.ts'), ...args], { encoding: 'utf8' });
  for (const [args, code, message] of [
    [['report', '--run', 'x', '--tasks', 'money-split'], 1, /^report does not take --tasks\. It takes --run, --markdown, --json\.$/m],
    [['report', 'controls'], 1, /To choose a run, use --run controls/],
    [['validate', 'money-split', 'csv-stream'], 1, /^validate does not take "money-split csv-stream"\. To choose tasks, use --tasks money-split,csv-stream\.$/m],
    [['compare', 'a', 'b', '--config', 'x'], 2, /^compare does not take --config/],
    [['report'], 1, /^report needs --run <name>\. (Saved runs: |There are no saved runs yet)/],
    [['report', '--run', 'never-ran'], 1, /^No run named "never-ran" was found\. .* --run never-ran\. (Saved runs: |There are no saved runs yet)/],
    [['run', '--config', 'my config (2).json'], 1, /^"my config \(2\)" cannot be a run name, .*such as --run my-config-2$/m],
    [['constructor'], 1, /^Unknown command: constructor/],
  ] as [string[], number, RegExp][]) {
    const { status, stderr } = cli(...args);
    assert.equal(status, code, args.join(' '));
    assert.match(stderr, message);
  }
  const listed = cli('list', '--tasks', 'money-split');
  assert.deepEqual([listed.status, listed.stdout.trim().split('\n').length], [0, 1]);
});

test('an unknown task name is reported with the names that exist', async () => {
  await assert.rejects(loadTasks(['money-split', 'nope']), /Unknown task: nope\. Available tasks: .*money-split/);
});

test('a test that would run uncounted is refused', () => {
  assert.deepEqual(testNames("import { test } from 'node:test';\ntest('a', () => {});\ntest('b c', async () => {\n  const test = 1;\n});\n"), ['a', 'b c']);
  for (const hidden of ['test("double quotes", () => {});', "  test('indented', () => {});", "test.skip('skipped', () => {});", "test(`template`, () => {});", "it('alias', () => {});"]) {
    assert.throws(() => testNames(`test('a', () => {});\n${hidden}\n`), /1 test cannot be read/, hidden);
  }
});

test('a task with a broken task.json is refused by name, and its hash follows its files', async () => {
  const root = await fs.mkdtemp(path.join(dir, 'tasks-'));
  const task = path.join(root, 'sample');
  await fs.mkdir(path.join(task, 'workspace/test'), { recursive: true });
  await fs.mkdir(path.join(task, 'hidden'));
  await fs.writeFile(path.join(task, 'prompt.md'), 'Fix it.');
  await fs.writeFile(path.join(task, 'workspace/test/visible.test.mjs'), "test('v', () => {});\n");
  await fs.writeFile(path.join(task, 'hidden/hidden.test.mjs'), "test('h', () => {});\n");
  const load = async (meta: string) => { await fs.writeFile(path.join(task, 'task.json'), meta); return loadTasks(undefined, root); };
  const good = { title: 'Sample', category: 'parsing', difficulty: 'hard' };
  assert.deepEqual((await load(JSON.stringify(good))).map((t) => [t.id, t.title, t.difficulty]), [['sample', 'Sample', 'hard']]);
  // Looking at the task in Finder is not an edit; changing a file is.
  const { hash } = (await load(JSON.stringify(good)))[0]!;
  await fs.writeFile(path.join(task, 'workspace/.DS_Store'), 'x');
  assert.equal((await loadTasks(undefined, root))[0]!.hash, hash);
  await fs.writeFile(path.join(task, 'workspace/new.mjs'), 'x');
  assert.notEqual((await loadTasks(undefined, root))[0]!.hash, hash);
  await assert.rejects(load('{ "title": '), /sample\/task\.json is missing or not valid JSON/);
  await assert.rejects(load('null'), /task\.json: title must be a non-empty string/);
  await assert.rejects(load(JSON.stringify({ ...good, category: ' ' })), /category must be a non-empty string/);
  await assert.rejects(load(JSON.stringify({ ...good, difficulty: 'easy' })), /difficulty must be one of medium, hard, expert/);
});

test('a missing or malformed config file is named in the error', async () => {
  await assert.rejects(loadConfig(path.join(dir, 'absent.json')), /Config file not found: .*absent\.json/);
  const broken = path.join(dir, 'broken.json');
  await fs.writeFile(broken, '{ "trials": 3,');
  await assert.rejects(loadConfig(broken), /broken\.json is not valid JSON/);
  const good = path.join(dir, 'good.json');
  await fs.writeFile(good, JSON.stringify({ maxCostUsd: 1, models: [spec] }));
  assert.equal((await loadConfig(good)).trials, 3);
  const shipped = path.join(PROJECT_ROOT, 'configs');
  for (const file of await fs.readdir(shipped)) await loadConfig(path.join(shipped, file));
});

test('reporting on a run that does not exist says so', async () => {
  await assert.rejects(new Journal(path.join(dir, 'never-ran')).manifest(), /No run named "never-ran" was found/);
});
