# lanewright

A Claude Code plugin that ships big changes task by task. The `plan` skill breaks a spec, an epic or
an issue list into **lanes** (one PR each) wired into a dependency graph. The `run` skill runs them
on the Workflow tool: worker workflows claim each lane as soon as its dependencies have merged and
no running lane, and no lane whose PR is still open, touches the same files (in this run or another running one in the same state directory), and drive its PR through implementation, delta review,
gates and a serial merge, in parallel git worktrees.

Each lane gets:

- a **brief**: a cheap agent gathers the issues, references, code anchors and commands, so the
  expensive agent starts coding instead of exploring;
- a long-lived **implementation agent**. It opens the PR and fixes every review round, CI failure
  and conflict, handing over to a fresh agent at checkpoints to keep its context small (after a checkpoint past the first push a cheap watcher holds its mailbox, and the fresh agent starts only when a message needs it, or for a note sent with `lw note --wake`);
- a long-lived **review agent**. It reviews the first push in full, then re-reviews only each delta,
  keeping its context between rounds, and asks for the merge once the PR is clean;
- a **merger** that works one lane at a time: it checks the approved head, updates a branch that is
  behind (profile `updateBranch`), runs the lane's **gates** (CI, open review threads, local checks
  such as a full verify, the owner's approval for sensitive lanes, and a check that merging a PR
  closes no issue outside the lane) and lands the lane: squash-merge, leave the PR open (`pr-only`),
  or squash into a local branch with no remote at all (`local`).

The agents talk through a file mailbox (`cli/lw.mjs`, Node.js 22.13 or later), so a run survives restarts and resumes from
its saved state. The session that runs the run can send a running lane a message (`lw note`).

## Layout

| Path | What it is |
| --- | --- |
| `engine/lanes.js` | the Workflow script: lane lifecycle, tracks, waves, the merger and the helper broker it starts on the first helper request, built from `src/engine/` (the run context and runtime passed in, `lw` command builders, agents, prompts, lifecycle, roles, brokers) and `src/shared/` (statuses, names, the prompt markers in `protocol.ts`) |
| `cli/lw.mjs`, `cli/lw-main.mjs` | the mailbox and run-state CLI (lane boxes, operator notes, request queues, lane claims, barrier, worktrees, gates, PR state, plan validation and graph view, profile resolution), built from `src/cli/` and `src/shared/`; `lw.mjs` is the entry point with the Node version check |
| `agents/lw-*.md` | slim agent types, one per role: only the tools it uses, a small model and a turn cap for the mechanical roles; `lw agents --install` copies them into a project |
| `lw job` | a project's long commands (checks, test suites) without losing the agent's prompt cache: `lw job start --run <run> --lane <lane> -- <command>` runs one detached in the lane's worktree (`--review`: the review worktree), `lw job wait --id <id> --wait <secs>` collects its exit code and a capped tail in short waits ([long commands](docs/profile.md#long-commands)) |
| `lw engine` | a launch without the plan and profile in every Workflow's arguments: `lw engine --run <run> --out <file>` validates the plan, writes a copy of the engine with `plan.json` and the resolved profile as defaults (launch args still win) and prints the Workflow launches; `lw status` shows `stale_engine` when the stored plan has changed since (lanes added with `lw plan add` do not count) |
| `lw plan add` | lanes added to a running dependency-graph run: `lw plan add --run <run> <lanes.json>` checks them against the stored plan (slugs, deps, cycles, touches) and appends them; an `urgent` lane is claimed before the pending ones; `lw status` and `lw watch` show added lanes no worker has claimed, and what to relaunch once every worker has finished |
| `lw recover` | after the workflows died: `lw recover --run <run>` checks the brokers' alive markers, clears the stop, picks the next epoch and prints the profile's `recoverCommands` and the Workflow launches (merger first) for the main session to start; the CLI starts nothing |
| `lw metrics` | a read-only report of what a run's agents cost, from the agent transcripts Claude Code writes: `lw metrics --run <run> --transcripts <dir> [--compare <run2>]` prints, per role, lane and model, the agents, turns, context per turn, weighted tokens and their token share, cache writes by lifetime (5 minutes or 1 hour) (and, with pricing, cost and cost share), turns after a wait and the cache misses among them, thinking tokens, and the back-to-back read-only single-call turns that could have been batched (`batchable`, with `batchable.same_file` for those that read a file the previous turn read) (a cost when the profile has `pricing`); with the event log (profile `metrics`) also the tokens per lane stage and review round, per merged lane its rounds, wall time and PR-open-to-merge time, the cost per merged PR; minutes inside commands per role (`lw` waits, `lw job` waits, the rest), minutes per lane stage (with the event log) and, for the profile's `metricsCommands`, their calls and total and covered minutes; what each cache miss after a wait followed, from the agent's own transcript (its `lw` subcommand or its own command), with the tokens written again; `--compare` adds a table of totals, roles and models with deltas. Each agent and each response is counted once (of several copies of a transcript, the most complete; `copies_left_out` says how many were not read); the model names are printed as the transcripts hold them |
| `skills/plan/` | the skill that breaks a big piece of work into a dependency-graph plan |
| `skills/run/` | the skill that launches, monitors and resumes a run |
| `docs/profile.md` | the project profile reference |
| `examples/` | example plans (dependency graph, waves), the acis_golang profile, a gated profile (local verify, threads, owner approval), and `executors/` (a Codex CLI wrapper for an executor's `run` template and its profile entry, tested with a fake `codex`) |
| `sim/` | offline simulation of the engine with fake agents: `harness.ts` (the world, the fake agents, the in-memory mailbox) and `scenarios/*.test.ts`, one `node:test` file per scenario; scenario 1 also runs the built `engine/lanes.js` |
| `scripts/` | the build (`build.ts`), the type-check, the Workflow sandbox check (`check-engine.ts`), `npm run check` (`check.ts`), and `capture-golden.ts`, which writes every engine prompt function's output for fixed inputs into `tests/golden/` (`--check` compares) |
| `tests/` | CLI tests: `cli/*.test.ts` unit-test the Node CLI, `cli/engine-golden.test.ts` checks the engine's prompts against `golden/`, `cli/engine-lw.test.ts` parses every command builder's output with the CLI's argument table, `cli/engine-protocol.test.ts` checks the prompt markers the sim imports, and `cli/engine-context.test.ts` the run context; `cli/ported/*.test.ts` run the CLI as a separate process: mailbox and brokers (`lw.test.ts`), gates and integration modes (`gates.test.ts`), graph plans and claims (`graph.test.ts`), run adoption (`adoption.test.ts`), a long GraphQL refusal (`threads-refusal.test.ts`), the Node toolchain: check-engine, build, tsconfigs (`tooling.test.ts`); `cli/ported/helpers.ts` runs the CLI under test (`LW_CLI`) and writes the fake `gh` |

## Using it in a project

1. Install the plugin:
   ```
   /plugin marketplace add fatal10110/lanewright
   /plugin install lanewright@lanewright
   ```
2. Add `.lanewright/profile.json` to the project ([reference](docs/profile.md),
   [example](examples/acis/profile.json)). The profile holds everything project-specific: the
   GitHub repo, base branch, required CI checks, worktree setup, models per role, helper agents,
   the skills to follow, and the prompt text (checks, environment, brief steps, review rules).
3. Ask Claude to "plan" a spec or epic (the `plan` skill shows you the graph to approve), then to
   "run the lanes". For a ready list of issues, "run the lanes" plans and runs in one go.
   While the lanes run, the skill keeps `lw watch` going in the background: it wakes Claude when a
   lane ends, opens its first PR, waits on an unmerged lane, has a PR that conflicts or has no CI run, has a merge agent that did not answer or finds no advisor tool it was to use, or
   when the base branch turns red (lanes then wait instead of failing), so a stuck lane is reported at once
   instead of when the whole workflow ends. Before launching, the skill also checks that the
   project allows the merge call, and copies the engine to the session scratchpad (the Workflow
   tool refuses a script inside the plugin cache).

## Development

After any change to the engine or the CLI (Node 22.13 or later):

```bash
npm ci && npm run check
```

`npm run check` type-checks the TypeScript sources, rebuilds the generated files from `src/`
(`scripts/build.ts`) and fails if they differ from what is committed, checks the engine against
the Workflow sandbox (`scripts/check-engine.ts`), then runs the simulation
(`npm run sim`: every `sim/scenarios/*.test.ts`; one alone with
`node --import tsx --test sim/scenarios/<file>.test.ts`) and the TypeScript tests under `tests/cli/`. CI runs the same on Node 22.13 and 24.

The tests under `tests/cli/ported/` run the command in `LW_CLI` (default `node cli/lw.mjs`; a
relative path in it is taken from the repository root):

```bash
node --import tsx --test tests/cli/ported/*.test.ts
```

The Node CLI keeps the Python CLI's output contract: one JSON object on stdout on success
(`json.dumps` formatting, so `"stop": true` reads the same), plain text on stderr and exit 1 on an
error, exit 2 on a usage error, and `stopcheck`'s banner with exit 3. Its options must be spelled
in full: argparse's abbreviations (`--la` for `--lane`) are not accepted.

A run the Node CLI works on is adopted silently: it writes `<state>/<run>/.lw-runtime`. A run the
Python CLI started (its 0-byte `.lock` files are there, and no marker) keeps serving its in-flight
lanes, but refuses the commands that start new work (`release-worker`, `claim` without
`--record-only`, `take --requeue`, and `worktree` for a lane that has no worktree yet) with
`run started under the Python CLI: stop its workflows, then run lw resume --run <run>`; `lw resume`
adopts it. A refused `claim` still records its `--done` lanes. The threads gate decides that GraphQL
was refused on gh's whole error message, so a long refusal still falls back to the REST route.

The engine is plain JavaScript run by the Workflow tool. It has no filesystem access and no
`Date.now()` or `Math.random()`; everything that touches disk goes through the CLI, which its
agents run as `node <cli> --state <state> ...` (`cli` from the resolved profile).

## Origin

Extracted from five per-project wave runners (acis_public, turboHTTP, unity-asset-reader,
PooTracker, js-redis-server). The engine and CLI are from the unity-asset-reader copy. Two broker
fixes come from turboHTTP: a delivery acknowledgement, so a poller that loses a request gets it
served again, and a STOP confirmation before a broker ends.
