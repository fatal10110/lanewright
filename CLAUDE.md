# Agent rules for lanewright

lanewright is a Claude Code plugin: a Workflow script (`engine/lanes.js`), its file-mailbox CLI
(`cli/lw.py`), slim agent types (`agents/`), and the `run` skill. The README explains the parts.

- **No project-specific text in the engine or the CLI.** Names of languages, repositories, tools,
  test commands and review rules belong in a project's profile (`docs/profile.md`). If a project
  needs something the profile cannot express, add a profile field, document it in
  `docs/profile.md`, and cover it in the simulation or the tests.
- **No model names or IDs** in the engine, the CLI, the agents or the docs' defaults: a role that a
  profile does not name runs on the session model. Example profiles may name model aliases.
- The engine runs on the Workflow tool: no filesystem access, no `Date.now()`, no
  `Math.random()`, `export const meta` must stay a pure literal. Everything that touches disk
  goes through `cli/lw.py`, whose every output is one JSON object.
- The simulation (`sim/lanes_sim.mjs`) matches some prompt phrases (`RESUME:`, `CHECKPOINTS (`,
  `LANE BRIEF`, `N >= <n>: send final`, `is authoritative`, `--kind final --once --data '...'`). Keep them
  or update the simulation in the same change.
- Verify every change:
  ```bash
  npm ci && npm run check
  ```
  `npm run check` runs, in order: the type-check of every `tsconfig.json`, the build
  (`scripts/build.mjs`), a check that the generated files (`engine/lanes.js`, `cli/lw.mjs`,
  `cli/lw-main.mjs`, each once its `src/` source exists) match what is committed,
  `scripts/check-engine.mjs` (the Workflow sandbox rules above), `node sim/lanes_sim.mjs`,
  `python3 -m unittest discover -s tests`, and the TypeScript tests under `tests/cli/`.
  A new behavior gets a simulation scenario (engine) or a test (CLI).
