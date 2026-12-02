# lanewright

A Claude Code plugin that ships big changes task by task. The `plan` skill breaks a spec, an epic or
an issue list into **lanes** (one PR each) wired into a dependency graph. The `run` skill runs them
on the Workflow tool: worker workflows claim each lane as soon as its dependencies have merged and
no running lane touches the same files, and drive its PR through implementation, delta review,
gates and a serial merge, in parallel git worktrees.

Each lane gets:

- a **brief**: a cheap agent gathers the issues, references, code anchors and commands, so the
  expensive agent starts coding instead of exploring;
- a long-lived **implementation agent**. It opens the PR and fixes every review round, CI failure
  and conflict, handing over to a fresh agent at checkpoints to keep its context small;
- a long-lived **review agent**. It reviews the first push in full, then re-reviews only each delta,
  keeping its context between rounds, and asks for the merge once the PR is clean;
- a **merger** that works one lane at a time: it checks the approved head, updates the branch, runs
  the lane's **gates** (CI, open review threads, local checks such as a full verify, the owner's
  approval for sensitive lanes) and lands the lane: squash-merge, leave the PR open (`pr-only`), or
  squash into a local branch with no remote at all (`local`).

The agents talk through a file mailbox (`cli/lw.mjs`, Node.js 22.13 or later), so a run survives restarts and resumes from
its saved state.

## Layout

| Path | What it is |
| --- | --- |
| `engine/lanes.js` | the Workflow script: lane lifecycle, tracks, waves, merger and helper brokers, built from `src/engine/` (the run context and runtime passed in, `lw` command builders, agents, prompts, lifecycle, roles, brokers) and `src/shared/` (statuses, names, the prompt markers in `protocol.ts`) |
| `cli/lw.mjs`, `cli/lw-main.mjs` | the mailbox and run-state CLI (lane boxes, request queues, lane claims, barrier, worktrees, gates, PR state, plan validation and graph view, profile resolution), built from `src/cli/` and `src/shared/`; `lw.mjs` is the entry point with the Node version check |
| `cli/lw.py` | a forwarder that runs `node cli/lw.mjs` with the same arguments, so sessions, profiles and `stopTools` from before 0.2.0 still work (kept for one release) |
| `agents/lw-*.md` | slim agent types, one per role: only the tools it uses, a small model and a turn cap for the mechanical roles; `lw agents --install` copies them into a project |
| `skills/plan/` | the skill that breaks a big piece of work into a dependency-graph plan |
| `skills/run/` | the skill that launches, monitors and resumes a run |
| `docs/profile.md` | the project profile reference |
| `examples/` | example plans (dependency graph, waves), the acis_golang profile, and a gated profile (local verify, threads, owner approval) |
| `sim/` | offline simulation of the engine with fake agents: `harness.ts` (the world, the fake agents, the in-memory mailbox) and `scenarios/*.test.ts`, one `node:test` file per scenario; scenario 1 also runs the built `engine/lanes.js` |
| `scripts/` | the build (`build.mjs`), the type-check, the Workflow sandbox check (`check-engine.mjs`), `npm run check` (`check.mjs`), and `capture-golden.mjs`, which writes every engine prompt function's output for fixed inputs into `tests/golden/` (`--check` compares) |
| `tests/` | CLI tests: mailbox and brokers (`test_lw.py`), gates and integration modes (`test_gates.py`), graph plans and claims (`test_graph.py`), run adoption and the rollback check (`test_adoption.py`), a long GraphQL refusal (`test_threads_refusal.py`); the forwarder (`test_forwarder.py`); `_cli.py` runs the CLI under test (`LW_CLI`); `reference/lw_py.py` is the Python implementation, kept for the tests only; `cli/*.test.ts` unit-test the Node CLI, `cli/engine-golden.test.ts` checks the engine's prompts against `golden/`, `cli/engine-lw.test.ts` parses every command builder's output with the CLI's argument table, `cli/engine-protocol.test.ts` checks the prompt markers the sim imports, and `cli/engine-context.test.ts` the run context; `cli/ported/*.test.ts` are the TypeScript ports of every Python test (same scenarios and assertions; `cli/ported/helpers.ts` runs the CLI under test and writes the fake `gh`) |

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

## Development

After any change to the engine or the CLI (Node 22.13 or later, Python 3):

```bash
npm ci && npm run check
```

`npm run check` type-checks the TypeScript sources, rebuilds the generated files from `src/`
(`scripts/build.mjs`) and fails if they differ from what is committed, checks the engine against
the Workflow sandbox (`scripts/check-engine.mjs`), then runs the simulation
(`npm run sim`: every `sim/scenarios/*.test.ts`; one alone with
`node --import tsx --test sim/scenarios/<file>.test.ts`), the Python tests (`python3 -m unittest discover -s tests`, once against
the Python reference and once against the Node CLI) and the TypeScript tests under `tests/cli/`. CI runs the same on Node 22.13 and 24.

The CLI tests run the command in `LW_CLI` (default `python3 tests/reference/lw_py.py`, the Python
reference implementation; a relative path in it is taken from the repository root), so the same
tests check the Node CLI:

```bash
python3 -m unittest discover -s tests                         # the Python reference
LW_CLI="node cli/lw.mjs" python3 -m unittest discover -s tests  # the Node CLI
```

The TypeScript ports under `tests/cli/ported/` read the same `LW_CLI`, with `node cli/lw.mjs` as
their default:

```bash
node --import tsx --test tests/cli/ported/*.test.ts                                        # the Node CLI
LW_CLI="python3 tests/reference/lw_py.py" node --import tsx --test tests/cli/ported/*.test.ts  # the Python reference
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
