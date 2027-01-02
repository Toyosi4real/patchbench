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

`configs/local-example.json` shows how to add any server that speaks the Chat Completions format. A run does not start if a key named by `apiKeyEnv` is not set, no sign-in for the Claude API is found, or the Claude Code CLI cannot be found. Running the same command again continues a run that stopped. A run that is still in progress refuses to be started a second time, which would pay for its trials twice. Ctrl-C, or closing the terminal, stops the agents and commands in progress; trials that had finished are kept. Check the prices in a config before relying on its costs; the Claude ones were copied in December 2026.

## Other commands

```sh
npm run bench -- list                                    # the tasks, with difficulty and category
npm run bench -- run --config configs/controls.json --tasks money-split,csv-stream   # only some tasks
npm run bench -- run --config configs/controls.json --run trial-a                    # name the run yourself
npm run bench -- report --run controls                   # print saved results again and rebuild the dashboard
npm run bench -- report --run controls --markdown results.md --json results.json     # the same results as a table to paste, and as data
```

A run is saved in `runs/<name>/`, and the name defaults to the config file's name. `run` exits with code 2 when the run is incomplete: the spending limit stopped it before every trial had started, or trials could not run because of a provider error. It says which, and the same command continues the run.

## Gate a change

`compare` answers one question: did the candidate get worse than the baseline? It pairs two saved runs task by task, runs nothing and costs nothing, and exits with a code a CI job can act on.

```sh
# Two runs of the same models, for example before and after a change to the prompt
npm run bench -- compare before after --markdown gate.md --json gate.json

# Two models inside the published results: would swapping Sonnet for Haiku be a regression?
npm run bench -- compare results/claude-code-2026-12-26.jsonl,results/claude-code-expert-2026-12-26.jsonl \
                         results/claude-code-2026-12-26.jsonl,results/claude-code-expert-2026-12-26.jsonl \
                         --baseline-model sonnet --candidate-model haiku
```

The second command prints this, shortened here to the tasks that moved:

```text
claude-code-sonnet-5.6 (baseline) -> claude-code-haiku-5.5 (candidate)
UNSURE  Not enough evidence: the 14 point drop could be chance
  The candidate solved 31 of 36 trials and the baseline 36 of 36, over 12 shared tasks. 4 tasks fell
  and 0 rose, which chance alone would produce with p = 0.063; that is not below 0.05. It is not an
  all-clear either: a drop of up to 32 points is still consistent with these trials.

  Task             Baseline  Candidate  Change  p (exact)  Reading
  async-pool       3/3       1/3        -67     0.200      lower, not proven
  csv-stream       3/3       2/3        -33     0.500      lower, not proven
  upgradable-lock  3/3       2/3        -33     0.500      lower, not proven
  cron-timezones   3/3       2/3        -33     0.500      lower, not proven

  Solve rate       100%      86%        -14 points (95% interval -32 to +8)
  Cost per solve   $0.075    $0.013     0.17x
  Median time      28.3s     31.4s      +3.1s

  Caution: Task versions and harness settings could not be checked for either run: ... are bare
  results files with no manifest.
```

![The comparison page for the same two models: gate undecided, a 14 point drop that could be chance, with each task's trials side by side](docs/compare.jpg)

There are three possible answers, and the middle one is the common one with few trials:

| Answer | Meaning | Exit code |
|---|---|---|
| Regression | a drop is statistically supported and larger than `--max-drop` | 1 |
| Not enough evidence | neither a drop nor its absence can be shown | 0, or 3 with `--require-evidence` |
| No regression, or improved | a drop of more than `--clear-within` points is ruled out | 0 |

Exit code 2 means the gate could not do its work: the runs could not be compared at all, an option was mistyped, or a summary could not be saved. Only a regression exits with 1. The control subjects show the other two answers: in a control run, `--baseline-model oracle --candidate-model null` fails the gate, and two control runs of 15 trials each pass it for the oracle.

**How it decides.** The tests are exact; none relies on a bell-curve approximation, which is wrong at these sample sizes.

- *Overall:* an exact paired sign-flip test on each task's change in solve rate. If the two runs were interchangeable, each task's change was as likely to point the other way, so the observed total is ranked among every such flip. The task is the unit, as everywhere in PatchBench. It is the same test as the dashboard's, one-sided: the p = 0.125 in the results above is its two-sided value.
- *Each task:* Fisher's exact test on solved and unsolved trials, with Holm's correction for the number of tasks examined. A task that clearly broke fails the gate even when the average hides it.
- *How large:* the difference between two exact (Clopper-Pearson) intervals. Unlike resampling it stays honest when every trial was solved: 36 of 36 on both sides still leaves room for an 11 point drop, so that is reported as not enough evidence instead of an all-clear.

**What is compared.** Only tasks both runs attempted in the same version, checked by content hash. A task that was edited, added, removed or never scored on one side is left out and listed with the reason. Different step or time limits, a different setup, different trial counts and results files with no manifest are called out as cautions. Cost per solve and median time are shown as plain differences and not tested.

Each side is a run name, a run folder or a results `.jsonl` file, and several can be joined with commas. Without `--baseline-model` and `--candidate-model`, models with the same name are paired. `--alpha` sets the p-value needed (default 0.05), `--max-drop` the drop that is tolerated (default 0 points) and `--clear-within` the allowance for an all-clear (default 10 points). `--markdown` writes a summary sized for a pull-request comment, `--json` the full report, and `--html` chooses where the comparison page goes (default `runs/comparisons/`).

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

Each model needs an `id` (your name for it, used in results), a `provider` (`anthropic`, `openai-compatible`, `claude-code` or `scripted`) and a `model` (the provider's name for it). `effort` is optional for `anthropic` and `claude-code`: `low`, `medium`, `high`, `xhigh` or `max`. The two API providers also need `pricing`, in US dollars per million tokens: `input` and `output`, optionally `cacheRead` and `cacheWrite`, and optionally a second card under `long` for prompts above `long.above` tokens. `openai-compatible` needs `baseUrl`, and `apiKeyEnv` names the environment variable that holds its key, and `extraBody` adds fields to every request. `claude-code` accepts `binary`, the path to the CLI.

A misspelled setting is an error, not a silent default, and so is a setting the chosen provider would ignore: `effort` with `openai-compatible`, for example, belongs in `extraBody` under the name that server uses. A run can continue with different `trials`, `concurrency` or `maxCostUsd`; any other change needs a new `--run` name, so that one run never mixes results made under different rules.

## How a trial works

1. The starting code is copied to a new temporary folder.
2. The model reads, edits and runs code there, using five simple tools. Every API model gets the same tools and prompt.
3. Its source files are copied to a second, clean folder. The original tests and the hidden tests are added there, and everything is run. If the code loops forever or uses up all memory, the tests it kept from reporting are run again one at a time, so the result names the test at fault. Such a trial is never counted as solved.
4. The result and every changed file are saved. So is every step an API model took; for Claude Code, only its final reply is.

## Design decisions

- **Model-written code is treated as hostile.** Commands run under the operating system's sandbox: no network, no access to home folders, other disks, the temporary folders, app caches, other trials or the solutions, and none of your environment variables. The tests in `test/sandbox.test.ts` try to break each rule.
- **Silence is failure.** Expected test names are known in advance, so a test only counts if it reports a pass. Quitting early gains nothing.
- **Provider failures are not model failures.** Trials that hit an outage or the spending limit are left out of the score and shown separately.
- **Uncertainty is shown.** Three tries at one task are not three independent facts, so intervals and comparisons use the number of tasks. With twelve tasks they are wide.
- **Refusals count.** Automatic fallback to another model is off, because it would credit one model with another's work.

## Limits

- Twelve small JavaScript tasks say little about large codebases or other languages.
- The tasks and reference solutions were written with AI as an assistant (Claude), which could favour Claude models.
- The tasks are public, so future models may have seen them.
- Tests run in the same process as the code they check, and that code loads first. Three ways of using that to forge a pass are closed and tested in `test/forgery.test.ts`: replacing the assertion functions (they are frozen before the code loads), rewriting the hidden tests (they are absent while the visible tests run, every run gets a fresh folder, and test files are read-only), and declaring passing tests under the expected names before quitting (a result counts only when it was declared in the test file, and a file whose tests all pass is believed only if a check of the grader's own, placed at its end, failed as it must). This is not a boundary. Code that reads the test file while it runs and imitates those checks can still be recorded as solved; only running the tests in a separate process would rule that out. Every changed file is saved with its trial, so such an attempt can be seen.
- `claude-code` rows use that product's own prompt and tools, without a shell. Compare them with each other, not with API rows. They are confined by Claude Code's restricted mode, not by this project's sandbox.
- The spending limit is checked between requests, so requests already in progress can go slightly past it. Claude Code enforces its own limit, so its trials running at once are each given a share of what is left; one that uses up its share is left unscored and tried again when the run continues. One that runs out of time is stopped before it can report its cost, so the total is then shown as "at least". Costs are estimates from token counts.

## Add a task

Create `tasks/<name>/` with `task.json`, `prompt.md`, `workspace/`, `hidden/hidden.test.mjs` and `solution/`, then run `npm run validate`, or `npm run validate -- --tasks <name> --repeat 20` to grade the solution twenty times and catch a test that only sometimes passes. It rejects a task whose solution fails, whose starting code already passes, or whose `solution/` holds a file the grader would never use, and it reports on every task even when one cannot be loaded. The first check takes over a minute, because some starting code loops forever; its grade is then kept until the task, the grading code or Node changes. `--fresh` grades it again.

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
| `src/baseline.ts` | grades the starting code, and keeps that grade between runs |
| `src/preflight.ts` | checks the setup before anything is spent |
| `src/providers/` | one adapter per kind of model |
| `src/stats.ts` | intervals, paired comparison and the exact tests |
| `src/compare.ts`, `assets/compare.html` | the regression gate and its page |
| `src/journal.ts` | crash-safe results and resuming |
| `src/report.ts`, `assets/dashboard.html` | terminal summary and dashboard |

MIT licence.
