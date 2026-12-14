# Agent rules for lanewright

lanewright is a Claude Code plugin: a Workflow script (`engine/lanes.js`), its file-mailbox CLI
(`cli/lw.mjs`, built from `src/cli/`), slim agent types (`agents/`), and the `run` skill. The README explains the parts.

- **No project-specific text in the engine or the CLI.** Names of languages, repositories, tools,
  test commands and review rules belong in a project's profile (`docs/profile.md`). If a project
  needs something the profile cannot express, add a profile field, document it in
  `docs/profile.md`, and cover it in the simulation or the tests.
- **No model IDs anywhere, and no model names in the engine or the CLI.** A role the profile does
  not name runs on its agent type's model: the agent files in `agents/` may name a model alias
  (`haiku`, `sonnet`) as the cheap default for a mechanical role, or `inherit`. Example profiles may
  name aliases.
- **Token budget.** Every workflow agent runs as a slim type from `agents/`: only the tools its step
  uses, never `Agent` or MCP tools, a turn cap for short-lived roles. The engine never falls back to
  the default subagent (every tool) unless the profile opts a role in; keep it that way.
- The engine runs on the Workflow tool: no filesystem access, no `Date.now()`, no
  `Math.random()`, `export const meta` must stay a pure literal. Everything that touches disk
  goes through `cli/lw.mjs` (`node <cli> --state <state> ...`), whose every output is one JSON object.
- The simulation (`sim/harness.ts`, scenarios in `sim/scenarios/*.test.ts`) matches some prompt
  phrases (`RESUME:`, `CHECKPOINTS (`, `LANE BRIEF`, `N >= <n>: send final`, `is authoritative`, `- merged (the PR landed without this request`, `This lane lands only on the owner's explicit approval`,
  `--kind final --once --data '...'`, `notes=merge broker not running`, and `LANEWRIGHT TASK.`, which every agent's task opens with). They live in `src/shared/protocol.ts`: the prompts and the
  simulation both import them, and `tests/cli/engine-protocol.test.ts` checks that the prompts carry
  them and that the simulation uses each one. The golden prompts (`tests/golden/`) guard the text
  around them, so the shared constants do not make the simulation's check circular; a marker change
  updates the goldens in the same change.
- The engine keeps no module state: `main()` builds one `RunContext` (`src/engine/context.ts`: the
  args and profile, the run's mutable state, the Workflow runtime as `ctx.rt`) and passes it down.
  Prompts are pure functions of the run config and their inputs, and write every `lw` command line
  with the builders in `src/engine/lw.ts` (`tests/cli/engine-lw.test.ts` parses what they produce with
  the CLI's argument table).
- Verify every change:
  ```bash
  npm ci && npm run check
  ```
  `npm run check` runs, in order: the type-check of every `tsconfig.json`, the build
  (`scripts/build.ts`), a check that the generated files (`engine/lanes.js`, `cli/lw.mjs`,
  `cli/lw-main.mjs`, each once its `src/` source exists) match what is committed,
  `scripts/check-engine.ts` (the Workflow sandbox rules above), the simulation (`npm run sim`), and
  the TypeScript tests under `tests/cli/`.
  A new behavior gets a simulation scenario (engine: a new `sim/scenarios/<nn>-<name>.test.ts` on a
  fresh world from `sim/harness.ts`) or a test (CLI).
- The engine's source is `src/engine/`; `engine/lanes.js` is built from it. `tests/golden/` holds the
  text of every prompt function called with fixed inputs (`tests/cli/golden-prompts.ts`, three run
  shapes; `tests/cli/engine-golden.test.ts` checks them). A change that alters a prompt on purpose
  rewrites them with `node --import tsx scripts/capture-golden.ts` in the same change, and its PR explains the
  diff.
