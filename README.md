# PatchBench

Which AI coding model should you trust with which job? PatchBench gives several models the same broken code, lets them work in a sandbox, and grades the result with tests they never see.

![A PatchBench report: Sonnet 5.6 solved all 8 tasks in every trial, Haiku 5.5 missed 3 of 24 trials, with a mark for each trial](docs/report.jpg)

## Results

26 December 2026, through Claude Code without a shell, so neither model could run its code. Twelve tasks, three tries each.

| Model | Trials solved | Solve rate (95% interval) | Solved every time | Cost per solve | Median time |
|---|---|---|---|---|---|
| Sonnet 5.6 | 36 of 36 | 100% (76% to 100%) | 12 of 12 tasks | $0.08 | 28.3s |
| Haiku 5.5 | 31 of 36 | 86% (58% to 97%) | 8 of 12 tasks | $0.013 | 31.4s |

- **The gap is not statistically clear** (p = 0.125). Haiku slipped on four of twelve tasks.
- **All five Haiku failures were real bugs.** Twice, its concurrency limiter never finished when two running calls both failed. Once each, its CSV parser never cleared a held-back carriage return, its cron scheduler repeated or misplaced runs around clock changes, and its lock used one private name for both a field and a method, so the file could not load.
- **Haiku costs about a sixth as much per solved task.** With good tests to catch its slips, it is a sensible first try. Where a subtle bug could go unnoticed, these results favour Sonnet.
- **Four tasks were added as harder ones, and Sonnet still solved them all.** The set cannot yet rank stronger models.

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

`configs/local-example.json` shows how to add any server that speaks the Chat Completions format. Running the same command again continues a run that stopped. Ctrl-C stops the agents and commands in progress; trials that had finished are kept. Check the prices in a config before relying on its costs; the Claude ones were copied in December 2026.

## Other commands

```sh
npm run bench -- list                                    # the tasks, with difficulty and category
npm run bench -- run --config configs/controls.json --tasks money-split,csv-stream   # only some tasks
npm run bench -- run --config configs/controls.json --run trial-a                    # name the run yourself
npm run bench -- report --run controls                   # print saved results again and rebuild the dashboard
```

A run is saved in `runs/<name>/`, and the name defaults to the config file's name. `run` exits with code 2 when the spending limit stopped it before every trial had started.

## Config settings

| Setting | Default | Meaning |
|---|---|---|
| `models` | required | the models to test, described below |
| `maxCostUsd` | required | spending limit for the whole run, in US dollars |
| `trials` | 3 | tries per model at each task |
| `concurrency` | 2 | trials running at once |
| `maxSteps` | 40 | replies a model may give in one trial |
| `trialTimeoutSec` | 900 | time limit for one trial |
| `commandTimeoutSec` | 60 | time limit for one command the model runs |

Each model needs an `id` (your name for it, used in results), a `provider` (`anthropic`, `openai-compatible`, `claude-code` or `scripted`) and a `model` (the provider's name for it). `effort` is optional: `low`, `medium`, `high`, `xhigh` or `max`. The two API providers also need `pricing`, in US dollars per million tokens: `input` and `output`, optionally `cacheRead` and `cacheWrite`, and optionally a second card under `long` for prompts above `long.above` tokens. `openai-compatible` needs `baseUrl`, and `apiKeyEnv` names the environment variable that holds its key, and `extraBody` adds fields to every request. `claude-code` accepts `binary`, the path to the CLI.

A misspelled setting is an error, not a silent default. A run can continue with different `trials`, `concurrency` or `maxCostUsd`; any other change needs a new `--run` name, so that one run never mixes results made under different rules.

## How a trial works

1. The starting code is copied to a new temporary folder.
2. The model reads, edits and runs code there, using five simple tools. Every API model gets the same tools and prompt.
3. Its source files are copied to a second, clean folder. The original tests and the hidden tests are added there, and everything is run.
4. The result, every step and every changed file are saved.

## Design decisions

- **Model-written code is treated as hostile.** Commands run under the operating system's sandbox: no network, no access to your home folder, other trials or the solutions, and none of your environment variables. The tests in `test/sandbox.test.ts` try to break each rule.
- **Silence is failure.** Expected test names are known in advance, so a test only counts if it reports a pass. Quitting early gains nothing.
- **Provider failures are not model failures.** Trials that hit an outage or the spending limit are left out of the score and shown separately.
- **Uncertainty is shown.** Three tries at one task are not three independent facts, so intervals and comparisons use the number of tasks. With twelve tasks they are wide.
- **Refusals count.** Automatic fallback to another model is off, because it would credit one model with another's work.

## Limits

- Twelve small JavaScript tasks say little about large codebases or other languages.
- The tasks and reference solutions were written with AI as an assistant (Claude), which could favour Claude models.
- The tasks are public, so future models may have seen them.
- Tests run in the same process as the code they check. Code written specifically to forge this bench's results could do so; saved traces make that visible, not impossible.
- `claude-code` rows use that product's own prompt and tools, without a shell. Compare them with each other, not with API rows. They are confined by Claude Code's restricted mode, not by this project's sandbox.
- The spending limit is checked between requests, so requests already in progress can go slightly past it. Costs are estimates from token counts.

## Add a task

Create `tasks/<name>/` with `task.json`, `prompt.md`, `workspace/`, `hidden/hidden.test.mjs` and `solution/`, then run `npm run validate`. It rejects a task whose solution fails, or whose starting code already passes.

- `task.json` holds a `title`, a `category` and a `difficulty` of `medium`, `hard` or `expert`.
- `workspace/` is the starting code, with its visible tests in `test/visible.test.mjs`. `solution/` holds only the files that differ from it.
- Tests must be top-level `test('name', ...)` calls with the name in single quotes, and every name must be unique within the task.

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
