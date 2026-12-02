# Changelog

## 0.4.0

- A lane that ended without merging but has a PR or a pushed head (`merge_blocked`, `ready`,
  `awaiting_owner`, ...) keeps holding its `touches` and `hot` group: an overlapping lane waits
  (pending, never skipped) instead of branching from a base without its change (#51).
- New `lw touched`: records the paths a lane's head actually changed. They count as touched in the
  overlap check, and `lw status` reports paths changed outside a lane's declared `touches` (#53).
- New `lw watch --run <run> [--wait <s>]`: blocks until a lane ends, opens its first PR, starts
  waiting on a holder, or the run ends, and prints the change once. The `run` skill now starts it
  in the background after launch, checks the merge allow rule before launch, and copies the engine
  into the session scratchpad before passing it as `scriptPath` (#52).
- `lw worktree <lane> --remove` also removes the lane's review and `gate-<lane>` worktrees,
  stopping a gate check that still runs there (#54).
- `laneModels` rules take `"escalate": true`: a failed or stalled lane that is retried runs its
  implementation agent on the session model instead of the rule's model (#46).
- The build and check scripts are TypeScript (`scripts/*.ts`, run with `node --import tsx`); the
  only JavaScript files left are the three committed bundles (#49).

## 0.3.0

- Removed `cli/lw.py`, the forwarder kept for one release. The CLI is `cli/lw.mjs` only. A session,
  profile or `stopTools` entry that still runs `python3 .../cli/lw.py` now fails: rerun
  `lw profile --write` with the updated plugin and use the `cli` it prints (it ends in `.mjs`).

## 0.2.0

- The CLI is Node: `cli/lw.mjs` (Node >= 22.13, see `engines` in `package.json`), built from
  `src/cli/`. Its locks live in SQLite databases (`node:sqlite`) instead of `fcntl` lock files.
- The engine (`engine/lanes.js`) and the simulation (`sim/`) are TypeScript, built from `src/engine/`
  and `sim/`; the engine is split into modules and passes one run context down.
- The Python tests are gone; the CLI is covered by the TypeScript tests under `tests/cli/`.
- `cli/lw.py` only forwards its arguments to `node cli/lw.mjs`, so sessions, profiles and
  `stopTools` from before 0.2.0 keep working. It is removed in 0.3.0.
- A run the Python CLI started is adopted by `lw resume` (see `docs/history/refactor-plan.md`,
  "Upgrade path").
- Added the MIT `LICENSE`; the plugin manifest names the license, author and homepage.
