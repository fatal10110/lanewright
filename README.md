# lanewright

A Claude Code plugin that ships big changes task by task. You group issues or tasks into **lanes**
(one PR each). lanewright runs the lanes in parallel git worktrees and drives each PR through
implementation, delta review, CI and a serial merge, on the Workflow tool.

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

The agents talk through a file mailbox (`cli/lw.py`), so a run survives restarts and resumes from
its saved state.

## Layout

| Path | What it is |
| --- | --- |
| `engine/lanes.js` | the Workflow script: lane lifecycle, tracks, waves, merger and helper brokers |
| `cli/lw.py` | the mailbox and run-state CLI: lane boxes, request queues, barrier, worktrees, PR state, CI wait, plan validation, profile resolution |
| `agents/lw-*.md` | slim agent types, one per role, each with only the tools it uses |
| `skills/run/` | the skill that plans, launches, monitors and resumes a run |
| `docs/profile.md` | the project profile reference |
| `examples/` | an example plan, the acis_golang profile, and a gated profile (local verify, threads, owner approval) |
| `sim/lanes_sim.mjs` | offline simulation of the engine with fake agents |
| `tests/` | CLI tests: mailbox and brokers (`test_lw.py`), gates and integration modes (`test_gates.py`) |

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
3. Ask Claude to "run the lanes" for a set of issues. The `run` skill builds the plan, shows it to
   you, and launches the Workflows.

## Development

After any change to the engine or the CLI:

```bash
node sim/lanes_sim.mjs
python3 -m unittest discover -s tests
```

The engine is plain JavaScript run by the Workflow tool. It has no filesystem access and no
`Date.now()` or `Math.random()`; everything that touches disk goes through `cli/lw.py`.

## Origin

Extracted from five per-project wave runners (acis_public, turboHTTP, unity-asset-reader,
PooTracker, js-redis-server). The engine and CLI are from the unity-asset-reader copy. Two broker
fixes come from turboHTTP: a delivery acknowledgement, so a poller that loses a request gets it
served again, and a STOP confirmation before a broker ends.
