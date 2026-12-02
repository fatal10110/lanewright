# Plan: Python → Node, JS/MJS → TypeScript, and a split into modules (v4)

v4 applies three rounds of independent review against the code (round 1: 20 findings, round 2: 12, round 3: 7).
The changelog is at the end.

## Why

One language and one runtime across the engine, CLI, simulation and tests. Types shared between
the engine and the CLI, which today duplicate statuses, name rules, gate normalization, worktree
naming and the status-line format. The price: `node` becomes a hard runtime requirement in place of
`python3`. The run skill checks for it before launching (Phase 2a).

## Constraints

1. **The Workflow tool runs JavaScript.** The engine is compiled into one script. Its first
   statement is `export const meta = {...}` as a pure literal, its body uses the globals `agent`,
   `parallel`, `log`, `phase` and `args`, and it ends with a top-level `return`
   (`engine/lanes.js:970-973`).
2. **The plugin installs by `git clone`, with no build step.** Compiled files are committed **at
   the paths users and docs already use**: `engine/lanes.js` and `cli/lw.mjs`, each with a
   "generated, do not edit" header. Source goes in `src/`. CI fails if a committed file differs
   from a fresh build.
3. **The CLI's contract with agents is kept exactly:**
   - Success prints one JSON object on stdout.
   - Errors print plain text on stderr and exit 1 (`SystemExit(msg)`; the tests assert on the
     stderr text, for example `test_gates.py:160,163`).
   - argparse usage errors exit 2.
   - `stopcheck` prints a plain-text banner and exits 3, or prints nothing and exits 0
     (`lw.py:1333-1337`).
   - CLAUDE.md's "every output is one JSON object" is corrected to say this.
4. **State stays readable both ways.** A Python-era state directory can be adopted by Node with
   `lw resume`, and Node-written state stays readable by Python (rollback). This covers
   `NNNNNN.json`, `.seq` (it stays the authority for sequence numbers), `state.json`, the request
   queues, epoch-second timestamps and heartbeat mtimes. Live mixing (Python and Node serving the
   same run at once) is not supported and is refused (see "Upgrade path").
5. **Callers outside this repo keep working.** `stopTools` in user projects call `lw stopcheck`
   (`docs/profile.md:150`). Sessions and runs started before the update hold the old `cli` path
   in their saved profile.

## Target layout (about 30 modules)

```
src/
  shared/
    types.ts       Profile, Plan, Lane, Gate, LaneState, message/request shapes
    status.ts      the status sets, kept as separate named sets because they differ on purpose
                   (FINAL has `stopped`, DONE_BEFORE does not; CLI FINISHED excludes it); one test per set
    names.ts       NAME/ID/SLUG/REPO/BRANCH regexes, integrate modes, gate normalization,
                   wf-/review- worktree naming, status-line format, MAX_WAIT (570)
    protocol.ts    the prompt markers the simulation matches (RESUME:, CHECKPOINTS (, LANE BRIEF, ...)
  engine/
    meta.json      written into the output as a literal by the build
    main.ts        dispatch by role; fails fast if profile.cli ends in .py (old saved profile)
    runtime.ts     typed Workflow globals, passed in
    context.ts     args + profile → RunContext, plus per-run mutable state (AT, STOPPING, hotLocks)
    agents.ts      agentAs with type fallback, schemas
    sync.ts        sem, withHot
    lw.ts          CLI command builders (sq() quoting, fixed argument order)
    prompts/       lane.ts (impl/review/brief), coord.ts (watch/final/barrier/claim/status), broker.ts (take/helper/deliver/merge)
    lifecycle.ts
    roles.ts       track, worker
    brokers.ts     serve, confirmStop, merger, helper
  cli/
    entry.ts       built with conservative syntax: Node version check, SQLite warning filter, then import('./lw-main.mjs')
    main.ts        dispatch; exit codes 1/2/3 and stderr as in constraint 3; always process.exitCode, never process.exit()
    args.ts        node:util parseArgs (tokens) + a subcommand table + extend/nargs+ for --set + --opt=value + -h
    config.ts      profile loading (no profile.json is fine; 4 commands run without --state), env vars, run adoption marker
    fsx.ts         atomic write, readJson, touch (utimesSync), sorted glob, stdin read
    lock.ts        see "Locks"
    proc.ts        proc_started, liveness, session pids/kill, detached spawn, POSIX shell quoting
    pycompat.ts    pyRepr, splitlines, parse_value
    mailbox.ts     send, recv, drain, state, status
    brokers.ts     ask, answer, answer-wait, take, request, requeue, ack ledger
    coord.ts       lock, barrier, finish-track, pause, stop, resume, stopcheck
    plan.ts        validate, graph, claim, release-worker
    git.ts         worktree + setup, ensure-base, local-merge, head-check, clean_update
    github.ts      gh api/graphql (LW_GH), pr-state, ci-wait, threads
    gates.ts       ci, threads, local, owner-approval, owner-approve
    profile.ts
sim/      harness.ts + scenarios/*.test.ts (Phase 5)
tests/    cli/*.test.ts (Phase 2b); golden/ prompt fixtures (Phase 3)
engine/lanes.js, cli/lw.mjs, cli/lw-main.mjs   generated, committed
cli/lw.py      from 2a: a forwarder of about 10 lines (os.execvp node cli/lw.mjs), kept for one release
tests/reference/lw_py.py   from 2a to 2c: the old Python CLI, for the parity and rollback checks only
```

**Runtime:** Node 22.13 or later, the first Node 22 release with `node:sqlite` unflagged. Node 18
and 20 are end-of-life. `cli/lw.mjs` is a small entry point built with conservative syntax: it
checks the version and exits with a clear message on an older Node, then imports the main bundle.
The run skill's preflight runs `node --version`, because Claude Code's native installer does not
put `node` on PATH. There are no runtime npm dependencies.

**Dev:** `typescript`, `esbuild` (pinned, with `target` set), `tsx`, `@types/node`, with a
committed lockfile. `.gitattributes` marks the generated files `linguist-generated`. CI runs on
Linux with git 2.38 or later (the tests read `/proc`, and the code uses `merge-tree --write-tree`),
on Node 22.13+ and 24.

## Locks (replacing `fcntl.flock`)

There are 8 call sites over 4 kinds of lock: `.state`, `.seq`, `locks/.<name>` and `.claim`
(`lw.py:196,247,558,561,571,1632,1765,1775`). They nest in fixed orders: `.seq` → `.state` and
`.claim` → `.state`. The `lw lock` command's own staleness (owner and `ts` in `<name>.json`) is
application logic and is ported as it is.

**Design: `node:sqlite` exclusive transactions.**
- Each lock is a SQLite database file next to the old name, for example `.state.lock.db`.
- Acquire: open it once per process (cached), set `PRAGMA busy_timeout`, then
  `BEGIN EXCLUSIVE`. On `SQLITE_BUSY`, loop, so a wait is unbounded like `flock`. Release:
  `COMMIT`.
- SQLite takes POSIX `fcntl` locks, which the kernel releases when the process dies. So there is
  no stale-lock detection, no pid or start-time check, no lock breaking, and no ABA race. This was
  tested in the review session on Node 22.23:
  - A waiter got the lock 1.5 s after the holder was SIGKILLed.
  - 20 processes making 50 locked increments each produced exactly 1000.
- **Gotchas the module handles** (both confirmed by the review):
  - Closing any descriptor of a file drops all of the process's `fcntl` locks on it. A plain
    `fs.openSync`/`closeSync` of a held `.db` released the lock to another process. So: one
    handle per lock file per process, and a test that nothing outside `lock.ts` opens
    `*.lock.db`.
  - A second acquire of the same lock in one process gets SQLITE_BUSY forever. `lock.ts` throws on
    re-entry. None of the 8 sites takes the same file twice; the nesting is always on different
    files.
  - Any error other than SQLITE_BUSY (for example ENOLCK on NFS or FUSE) is fatal, with a clear
    message.
  - The acquire loop is bounded by the call's remaining wait budget, or 60 s for a command with no
    `--wait`. No subprocess runs under any lock, so a longer hold means a stuck process. On
    timeout: exit 1, "lock <name> held too long". Never run past the Bash tool's 600 s timeout.
  - `PRAGMA journal_mode=DELETE`, never WAL. The lock database holds no data: the first commit
    writes the schema page, and a SIGKILL can leave a `-journal` file behind. That is harmless (no
    glob matches it), and SQLite rolls it back on the next open.
  - `entry.ts` filters only SQLite's ExperimentalWarning, before the dynamic import that loads
    `node:sqlite`. Every other warning still prints.
  - Signals need no special handling: a killed process loses its locks.
- `docs/profile.md` says the state directory must be on a local filesystem. That's parity with
  today: Linux NFS emulates `flock` with `fcntl` anyway.
- New file names, so Python's leftover 0-byte `.lock` files never get in the way, and a rollback
  never meets a file where Python expects its own.
- Tests: contention (N concurrent `send`s, no lost or duplicate seqs), a SIGKILLed holder, nested
  locks in both orders, and a state directory containing leftover Python `.lock` files.
- **Fallback, only if the Phase 0 spike rejects `node:sqlite`** (it is experimental in Node 22 and
  24): a lock directory that is created and removed only by `rename`, with an owner token checked
  before every removal and a breaker mutex. This design has known edge cases, and it would get its
  own review.

`.seq` stays the authority for sequence numbers. `drain` renames messages to `.drained`
(`lw.py:311`), so allocating by file existence would reuse sequence numbers.

## Upgrade path

- **From 2a, `cli/lw.py` is the forwarder.** Old sessions, saved profiles and `stopTools` that run
  `python3 …/lw.py` all reach Node.
  - The forwarder finds `lw.mjs` from `os.path.realpath(__file__)` and calls `os.execvp("node", …)`,
    which keeps stdin, cwd, the environment and exit codes.
  - If `node` is missing, it prints a stderr message and exits 1, not a traceback.
  - The Python implementation moves to `tests/reference/lw_py.py`, used only by tests, until 2c.
- **Run adoption is decided by evidence, not by a missing marker.** The session creates
  `<state>/<run>/` itself when it saves `plan.json` (`skills/run/SKILL.md:102`,
  `skills/plan/SKILL.md:84`), before any `lw` call, so a new run's directory always exists
  without a marker.
  - Only Python creates 0-byte `.lock` files (`lw.py:155`): `lanes/*/.state.lock`,
    `lanes/*/box/*/.seq.lock`, `.claim.lock` and `locks/.*.lock`.
  - No such files: the run is new or already Node's. Node writes `<run>/.lw-runtime` silently.
  - Such files and no marker: a Python-era run.
- **What a Python-era run refuses:** only the commands that start new work. These are
  `release-worker`, `claim` without `--record-only`, `take --requeue`, and `worktree` when it
  would create a new worktree. They exit 1 with:
  `run started under the Python CLI: stop its workflows, then run lw resume --run <run>`.
  - Everything an in-flight lane needs to finish goes through: `recv`, `send`, `state`, `take`,
    `answer`, `gate`, `claim --done`/`--record-only`, `finish-track`, `pause`, `stop`, `status`
    and `stopcheck`. A drain completes even if old agents reach Node through the forwarder.
  - `resume` adopts the run by writing the marker.
  - This holds whether a plugin update replaces the directory in place or installs beside the old
    version. Which one Claude Code does is checked in Phase 0, and the upgrade note is worded to
    match.
- **The upgrade note in the run skill:** `lw stop --run <run> --drain`, wait for the workflows to
  end, update the plugin, `lw profile --write`, `lw resume --run <run>`, then relaunch with a new
  epoch. The resume step is required: a drained run relaunched without it starts nothing
  (`worktree` refuses, and `claim` returns drain).
- **The `stopTools` docs** (`docs/profile.md`): tools call `node <cli> --state <state> stopcheck
  <path>`, taking `cli` from the resolved profile. `cli` now ends in `.mjs`. `python3 <old lw.py>`
  still works through the forwarder for one release.

## Port checklist (Python behavior to reproduce; one targeted test per item)

**Filesystem and paths**
- `Path.touch()` updates mtime, and broker liveness depends on it (`lw.py:366-371,518,615,618,900,1211`). Use `utimesSync`, not `open(p, 'a')`.
- `Path.resolve()` follows symlinks even for paths that don't exist (`lw.py:82,1795,1811`). Use `realpath` on the longest existing prefix (macOS: `/var` → `/private/var`).
- Directory listings are sorted everywhere they are globbed (`lw.py:251,270,328,458,520`).

**Values and formatting**
- Python `repr` in error messages the tests compare exactly (`test_gates.py:121,125,163,285,292`, `test_graph.py:275`, `test_lw.py:334`): `pyRepr`.
- `parse_value` accepts `NaN`, `Infinity` and `-Infinity`, and today writes JSON that `read_json` then silently discards. Store them as strings, the way `parse_value` already stores anything that is not JSON (`lw.py:163-167`).
- Truthiness: `[]` and `{}` are truthy in JS.
- Numeric-looking slugs (`101`): use `Map` where key order matters (`all_states`, `deps`, `by`, `level`).

**Text**
- `str.split()` with no argument, `splitlines` (`lw.py:1087`), and `re.fullmatch` → `^(?:…)$`.
- `branchPattern` is a user-supplied Python regex (`lw.py:91,1385,1841`). Moving to JS `RegExp` changes its dialect: no `(?P<…>)`, `\Z` or inline flags. Validate the pattern at `lw profile` time with a clear error, and document the change in `docs/profile.md`.

**Command line**
- argparse accepts abbreviated options (`--la`) and positionals mixed in with options (`lock --run r ... acquire`). Grep every prompt, skill and doc to confirm only full names are used, keep mixed positionals, and drop abbreviations (documented).

**Environment variables**
- `LW_POLL`, `LW_CI_POLL`, `LW_STATE`, `LW_SETUP_TIMEOUT`, `LW_GH` (the tests' fake-gh hook).
- `LW_SETUP_CMD` and `LW_SETUP_RC`, which only child processes read.

**Processes**
- Write the CLI async. A synchronous sleep blocks the event loop, and the `proc.poll()` loop in `run_setup` (`lw.py:722-726`) would never see the child exit.
- Detached setup and gates (`start_new_session=True`, `lw.py:716,1121`): `spawn({detached: true})` with file descriptors for stdio, then `unref()`.
- `getpgid`: read field 5 of `/proc/<pid>/stat`, falling back to `ps -o pgid=`.
- `kill(pid, 0)` failing with EPERM means the process is alive.
- Quoting: a POSIX `shellQuote` for `shlex.quote`. The `printf '{"rc": %d}'` wrapper (`lw.py:1117-1118`) and the deliberately unquoted `setup` are reproduced as they are.
- Timeouts: git 600 s, gh 120 s, ps 30 s. Today a timeout raises an uncaught `TimeoutExpired` (traceback, exit 1). Keep exit 1 with a plain stderr message.
- Every wait is capped at `MAX_WAIT` = 570 s (`lw.py:33,204-205,616`).
- gh calls pass ints with `-F` and strings with `-f` (`lw.py:937`).

**Configuration and I/O**
- `Config`: no `profile.json` is not an error (`lw.py:84-85`); the commands that run without `--state` (`lw.py:2063`); `Config.state` truthiness changes what `validate` checks (`lw.py:1390`).
- stdin (`-`): a TTY and a non-blocking descriptor (EAGAIN).
- `out()` adds `"stop": true` while a stop is requested (`lw.py:111-114`).
- Exit via `process.exitCode`, so a large JSON written to a pipe is not cut off.

- Python counts booleans as ints in `lane_errors` (`lw.py:1371`). Port this as an explicit `typeof === 'boolean'` acceptance, so validation is unchanged.

**Accepted difference (documented, not reproduced)**
- `JSON.parse` loses the difference between ints and floats. A stored `7.0` prints as `7` in status lines and output (`{"paused": 0}`), and `lane_errors` cannot reject `1.0` where it wants an int. Nothing in the tests or agents depends on it: the engine's `parseLines` uses `Number()`.

## Design improvements

- **Command builders (`engine/lw.ts`)** replace the hand-written `` `${MB} ...` `` strings. They
  keep `sq()` quoting and the argument order the sim's regex relies on
  (`--kind final --once --data '...'`). A test parses every concrete command the builders produce
  with the CLI's real argument table. Placeholder templates in prompts
  (`--data '<json object>' [--set key=value ...]`) are exempt; they're covered by the golden
  prompts.
- **Shared names and statuses** (`src/shared/`). They are imported by both sides, and the status
  sets keep their deliberate differences.
- **The engine takes its runtime as a parameter and keeps no module-level state.** `RunContext`
  holds `AT`, `STOPPING` and `hotLocks` for each run, so imported modules don't carry state from
  one simulation scenario to the next. Prompts become pure functions `(ctx, lane) → string`.
- **The engine sandbox is enforced twice:**
  - The engine compiles with `lib: es2022` and `types: []`. That blocks `fs`, `process` and `setTimeout`, but not `Date` or `Math`.
  - `scripts/check-engine.mjs` scans the bundle for `Date`, `Math.random`, `performance`, `crypto`, `setTimeout`, `process`, `require(` and `import`, and checks that `meta` is a literal.
- **Simulation phrases.** The sim imports its markers from `protocol.ts`. Golden prompt fixtures
  guard the text agents actually receive, so the shared constants don't make the sim's check
  circular. CLAUDE.md's rule about the sim's phrases is updated to say this.

## Phases (each one a PR; `npm run check` passes at every step)

**Order:** 0 → 1a → 1b → 1c → 2a. After 2a there are two tracks: 2b → 2c, and 3 → 4 → 5. 2a lands
before Phase 3 because it changes the `MB` string that appears in every golden prompt, the sim's
`PROFILE.cli`, prompt text (`lanes.js:181`), CLAUDE.md and the README. After Phase 3,
`engine/lanes.js` is generated, and engine edits go to `src/engine/`.

**Phase 0: tooling and spikes. No change in behavior.**
- Add `package.json` with a lockfile and pinned esbuild, the tsconfig files, `scripts/build.mjs`,
  `.gitattributes`, and `npm run check` (type-check, build, freshness diff, sim, tests).
- Add GitHub Actions on Linux, running Node 22.13+ and 24.
- **Workflow spike:** a hello-world engine built the same way (meta literal, then an esbuild IIFE,
  then a top-level `return await __lw.main(...)`), run once through the real Workflow tool. If the
  Workflow tool rejects it, change the build to plain concatenation before going further.
- **Lock spike:** the SQLite lock module and its tests on Node v22.13.0 exactly and on Node 24, on
  Linux in CI and on macOS by hand. Also run on v22.12 to confirm the entry point's version check
  stops before the import fails with `ERR_UNKNOWN_BUILTIN_MODULE`. If the spike fails, use the
  fallback in "Locks" and send that design for review.
- **Plugin update check:** confirm whether a Claude Code plugin update replaces the plugin
  directory in place or installs the new version beside the old one, and word the upgrade note
  to match.
- **Tests:** add a shared `tests/_cli.py` helper that turns `LW_CLI` into an absolute argv
  (`shlex.split`, resolved against the repo root, since the tests run with `cwd=proj`). Route all
  15 direct `subprocess.run([sys.executable, SCRIPT, ...])` calls and the three duplicated helpers
  through it. Separate `REPO_ROOT` from `SCRIPT` (`test_lw.py:377`, `test_graph.py:217`). Make the
  `cli` assertion (`test_lw.py:323`) check the path of the CLI under test. The fake `gh` stays
  Python, which is fine for a test tool.

**Phase 1: port the CLI, ordered by dependency.** There is no Python fallback. Each PR adds its
tests to `tests/node_subset.txt`, an explicit list of unittest IDs. The review mapped which commands
each of the 83 tests uses: about 14 in 1a, 43 in 1b and 26 in 1c. The three test classes each span
several phases, which is why the list is by test ID. CI runs that subset against
`LW_CLI=node cli/lw.mjs` and the full suite against Python.
- **1a, the base:** `entry`, `args`, `config`, `fsx`, `pycompat`, `profile`, `plan` (validate and
  graph, not claim yet).
- **1b, run state:** `lock`, `mailbox`, `brokers`, `coord`, `plan` claim. `stopcheck` is ported
  here, but its only test also needs `worktree`, so it joins the subset in 1c.
- **1c, the outside world:** `proc`, `git`, `github`, `gates`. All 83 pass.
- **Done when:**
  - All 83 tests pass against Node.
  - Adoption fixtures pass:
    - A new run directory holding only `plan.json` is adopted silently.
    - A Python-written run, with its leftover `.lock` files, refuses only the new-work commands
      until `lw resume`, then resumes.
  - A state directory written by Node is read by `tests/reference/lw_py.py` (the rollback check).

**Phase 2a: switch over.**
- `lw profile` writes `cli` = `…/cli/lw.mjs`.
- The engine's `MB` becomes `node ${TOOL}`, and the engine fails fast on a `.py` `cli`.
- `sim/lanes_sim.mjs:209` `PROFILE.cli` changes to match.
- `cli/lw.py` becomes the forwarder. The Python implementation moves to
  `tests/reference/lw_py.py`.
- Run adoption with `.lw-runtime`.
- Update the docs:
  - `skills/run`: preflight `node --version`, the upgrade note, all `python3 … lw.py` commands.
  - `skills/plan`.
  - `docs/profile.md`: the `branchPattern` dialect, how `stopTools` call `stopcheck`, the breaking changes.
  - README (lines 22, 30, 37, 59, 63) and CLAUDE.md (the verify command, the output contract).
  - The engine's "python heredoc" note (`lanes.js:181`) is reworded neutrally.
  - `examples/acis/prompts/env.md` keeps its own `python3 …/look.py`: that's project text.
- Bump `.claude-plugin/plugin.json` to 0.2.0.
- CI runs the Python tests against Node, and against the reference implementation. From 2a the
  default of `tests/_cli.py` is `tests/reference/lw_py.py`, because `python3 cli/lw.py` is now the
  forwarder and would test Node twice.

**Phase 2b: port the tests** to `tests/cli/*.test.ts` (`node --test` through `tsx`). Done when
every scenario has a counterpart (83 → 83 or more) and both suites pass.

**Phase 2c: remove Python.** Delete the Python tests and `tests/reference/`. The forwarder stays
until the next release. Clean `.gitignore`.

**Phase 3: move the engine into `src/engine/`, behavior unchanged.**
- **First commit:** a capture script records the prompts the current `lanes.js` sends in every
  simulation scenario into `tests/golden/`. The sim's timing makes raw captures differ from run to
  run (the review measured 455–457 prompts across 5 runs, with different hashes), so:
  - store each scenario's prompts as a de-duplicated, sorted set;
  - normalize the timing-dependent `claim` arguments (`--holding`, `--done`) and worker restart
    labels;
  - accept the fixtures only after 5 consecutive identical captures.
- Split the engine into modules with no change to prompt text or behavior. The build writes
  `engine/lanes.js`, so the launch paths don't change.
- **Done when:** every scenario passes and the normalized goldens match. Run the check 5 times in
  CI to catch any flakiness left.

**Phase 4: the engine design changes:** `RunContext` with per-run state, the runtime as a parameter,
the `lw.ts` builders, and `shared/` imports. Once prompts are pure functions, the goldens are
regenerated by calling them with fixed inputs (deterministic) and replace the sim-captured set.
Any change to prompt text updates the golden files deliberately, in the same PR.

**Phase 5: the simulation in TypeScript** (needs Phase 4's state-free modules): `sim/harness.ts`
plus one `node:test` file per scenario, importing the modules. One scenario still runs the built
`engine/lanes.js` through `AsyncFunction`, to test the real artifact.

## Risks

| Risk | Mitigation |
| --- | --- |
| `node:sqlite` is experimental and could change | One small module, a spike on both Node versions and on macOS, CI on 22 and 24, and a specified fallback |
| The Workflow tool rejects the bundle | Phase 0 spike, before any porting |
| A missed Python behavior | The checklist, a test per item, and the 83 parity tests run against Node through 2a and 2b |
| Old sessions, saved profiles and `stopTools` call `python3 lw.py` | The forwarder from 2a, the engine's fail-fast, run adoption, the upgrade note |
| `node` missing or too old on a user's machine | Preflight in the run skill, and a version check in the entry point that works on old Node |
| The committed build goes stale or isn't reproducible | Pinned esbuild and lockfile; CI diff |
| Golden prompts are flaky | Normalized, de-duplicated captures, accepted after 5 identical runs; deterministic goldens from Phase 4 |
| Timing-sensitive tests are flaky (Node starts more slowly, e.g. `LW_SETUP_TIMEOUT=0.3`) | Measure in Phase 1c and widen only the margins of the tests, not the CLI's defaults |

Out of scope: native Windows (the code depends on `setsid`, process groups and `/proc`).

## Decisions for the owner

1. Commit the built files (recommended) or have users build after install.
2. Keep the `lw.py` forwarder for one release (recommended) or break old callers at once.
3. Drop argparse's abbreviated options (recommended; nothing in the repo uses them) or emulate them.
4. Use `node:sqlite` for locks (recommended: kernel-released like `flock`, and tested) or the
   rename-based fallback with no experimental API.

## Changelog

**v2 (round 1, 20 findings):**
- The lock design is rewritten.
- The build writes to the existing paths.
- The test-harness changes are spelled out.
- The error contract is corrected.
- The forwarder is added, with fail-fast on an old saved profile.
- Node 22.
- The port checklist and inventory.
- Phase 1 is reordered by dependency and Phase 2 split.
- Golden prompts become permanent tests, with the phase order fixed.
- Fewer modules.

**v3 (round 2, 12 findings):**

| # | Change |
| --- | --- |
| 1 | Golden prompts are normalized and de-duplicated, accepted after 5 identical captures, and made deterministic in Phase 4 |
| 2, 3, 12 | Locks use `node:sqlite` (kernel-released, tested), which removes stale detection, breaking, temp directories and signal handling. The rename-based design is now the fallback. |
| 4 | The forwarder arrives in 2a; run adoption is a refusal, not a warning; `lw resume` is in the upgrade note |
| 5 | Int/float formatting is an accepted difference, not a checklist item |
| 6 | Sequence allocation by `O_EXCL` dropped; `.seq` stays the authority |
| 7 | 2a lands before Phase 3, and the shared files are listed |
| 8 | `stopTools` call `node <cli> --state <state> stopcheck` |
| 9 | A small entry point with conservative syntax for the version check |
| 10 | The Node subset is listed by unittest ID; `stopcheck` is counted in 1c |
| 11 | NaN and ±Infinity are stored as strings, not rejected |
| Round 1 items left partial | #1 and #6 by the forwarder in 2a and run adoption; #13 by the golden fix and the order; #14 by the simpler locks |

**v4 (round 3, 7 findings; the reviewer's verdict: ready to start Phase 0):**

| # | Change |
| --- | --- |
| 1 | Run adoption is decided by evidence (Python's leftover `.lock` files), because the session creates the run directory before any `lw` call; a missing marker no longer means Python-era |
| 2 | A Python-era run refuses only the commands that start new work; everything a draining lane needs goes through; a Phase 0 check of how plugin updates install |
| 3 | `lock.ts` throws on re-entry, treats non-BUSY errors as fatal, and bounds the acquire loop by the wait budget; a test that nothing else opens `*.lock.db` |
| 4 | `journal_mode=DELETE`, no data in the lock database, a local state directory documented |
| 5 | Only SQLite's warning is filtered; the spike runs on v22.13.0 exactly and checks v22.12 |
| 6 | The forwarder resolves its path with `realpath` and handles a missing `node`; from 2a the tests' Python default is the reference implementation |
| 7 | Contradictions fixed: `process.exitCode` everywhere, the boolean rule moved to the checklist, macOS spike by hand |
