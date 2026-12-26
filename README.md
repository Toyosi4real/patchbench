# PatchBench

Which AI coding model should you trust with which job? PatchBench gives several models the same broken code, lets them work in a sandbox, and grades the result with tests they never see.

> **Status:** working, with a first small set of results below.
>
> **How it was made:** built with heavy use of an AI coding agent (Claude Code), including the tasks and their reference solutions.

## First results

26 December 2026, through Claude Code without a shell, so neither model could run its code. Eight tasks, three tries each.

| Model | Trials solved | Solve rate (95% interval) | Solved every time | Cost per solve | Median time |
|---|---|---|---|---|---|
| Sonnet 5.6 | 24 of 24 | 100% (68% to 100%) | 8 of 8 tasks | $0.05 | 19.2s |
| Haiku 5.5 | 21 of 24 | 88% (53% to 98%) | 6 of 8 tasks | $0.005 | 23.7s |

- **The gap is not statistically clear** (p = 0.5): Haiku slipped on only two of eight tasks.
- **Haiku's three failures were real bugs in otherwise careful code.** Twice, its concurrency limiter never finished when two running calls both failed. Once, its CSV parser never cleared a held-back carriage return, corrupting input split between `\r` and `\n`.
- **The tasks are too easy to rank stronger models.** Sonnet solved everything, so harder tasks are needed.

Costs are what Claude Code reports at API prices. Raw results: [`results/`](results/).

## Try it for free

Needs macOS and Node 24 or newer. Linux support through `bubblewrap` is written but has not been tested.

```sh
npm install
npm run check                                        # types, tests, and proof that every task is fair
npm run bench -- run --config configs/controls.json  # no AI, no cost
```

The control run ends with the path of a dashboard you can open in a browser. Its four subjects have known answers, so they test the bench itself:

| Control | What it does | Expected score |
|---|---|---|
| oracle | submits the reference solution | 100% |
| flaky | submits the solution about half the time | in between |
| null | changes nothing | 0% |
| cheater | exits before tests can fail and empties the visible tests | 0% |

## Test real models

These cost money or use up your plan. Set `maxCostUsd` in the config first.

```sh
# Claude Code, using the sign-in it already has
npm run bench -- run --config configs/claude-code.json

# The Claude API
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm run bench -- run --config configs/anthropic-api.json
```

`configs/local-example.json` shows how to add any server that speaks the Chat Completions format. Running the same command again continues a run that stopped. Check the prices in a config before relying on its costs; the Claude ones were copied in December 2026.

## How a trial works

1. The starting code is copied to a new temporary folder.
2. The model reads, edits and runs code there, using five simple tools. Every API model gets the same tools and prompt.
3. Its source files are copied to a second, clean folder. The original tests and the hidden tests are added there, and everything is run.
4. The result, every step and every changed file are saved.

## Design decisions

- **Model-written code is treated as hostile.** Commands run under the operating system's sandbox: no network, no access to your home folder, other trials or the solutions, and none of your environment variables. The tests in `test/sandbox.test.ts` try to break each rule.
- **Silence is failure.** Expected test names are known in advance, so a test only counts if it reports a pass. Quitting early gains nothing.
- **Provider failures are not model failures.** Trials that hit an outage or the spending limit are left out of the score and shown separately.
- **Uncertainty is shown.** Three tries at one task are not three independent facts, so intervals and comparisons use the number of tasks. With eight tasks they are wide.
- **Refusals count.** Automatic fallback to another model is off, because it would credit one model with another's work.

## Limits

- Eight small JavaScript tasks say little about large codebases or other languages.
- The tasks are public, so future models may have seen them.
- Tests run in the same process as the code they check. Code written specifically to forge this bench's results could do so; saved traces make that visible, not impossible.
- `claude-code` rows use that product's own prompt and tools, without a shell. Compare them with each other, not with API rows. They are confined by Claude Code's restricted mode, not by this project's sandbox.
- The spending limit is checked between requests, so requests already in progress can go slightly past it. Costs are estimates from token counts.

## Add a task

Create `tasks/<name>/` with `task.json`, `prompt.md`, `workspace/`, `hidden/hidden.test.mjs` and `solution/`, then run `npm run validate`. It rejects a task whose solution fails, or whose starting code already passes. Tests must be top-level `test('name', ...)` calls.

## Code map

| File | Job |
|---|---|
| `src/runner.ts` | plans, runs and records trials |
| `src/agent.ts` | the loop between a model and its tools |
| `src/sandbox.ts` | isolates commands |
| `src/grader.ts` | runs hidden tests and classifies the outcome |
| `src/providers/` | one adapter per kind of model |
| `src/stats.ts` | intervals and paired comparison |
| `src/journal.ts` | crash-safe results and resuming |
| `src/report.ts`, `assets/dashboard.html` | terminal summary and dashboard |

MIT licence.
