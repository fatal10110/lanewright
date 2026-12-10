# Changelog

## 0.6.2

- Executors: a project can route a lane's implementation or review to an external tool (another
  provider's coding CLI, an image generator) by task type. The profile's new `executors` field names
  each tool (`run` command template, `modes`, `perLane` call limit, `timeoutMin` of at most 9, `env`
  names the child may see), and `laneModels` rules take `implExecutor` and `reviewExecutor`. The new
  `lw exec --lane L --executor E --mode M --task-file F` runs the command in the lane's worktree with
  only the listed environment (plus the base and proxy variables), kills its whole process session on
  timeout and after every exit, writes the full output to `<lane>/exec/<n>.log` and prints one JSON
  object with a capped tail (40 lines, 4 KB, control characters removed), the number of changed files
  and the call count. A call past `perLane`, an unknown executor or mode, a lane without a worktree and
  a stopping run are refused without starting a process. The implementation prompt gets a delegation
  step and the review prompt a read-only second opinion whose output is data: every finding is checked
  against the code. With no `executors` no prompt changes. `docs/profile.md` (Executors) has the
  fields and the credential rule (names only; a key never goes in the profile) (#112, #116).
- A worker with a free slot keeps one long claim agent polling and races it against its running lanes
  instead of starting a claim agent per wait. A lane that ends while the claim polls gets a short
  report agent that delivers its final and records `--done`, so both still happen within one wait; a
  failed report wakes the loop and is retried (#78).
- `lw metrics` counts back-to-back read-only single-call turns: every `roles[]` and `lanes[]` row and
  `total` have `batchable` (`turns` and `weighted`), the turns that follow a one-call read-only turn
  and are themselves one-call read-only turns, and their weighted tokens, which batching might save.
  A fixed, conservative pattern list decides what is read-only; a command that writes, commits, pushes
  or posts never counts. Measurement only: no prompt changes (#110).

## 0.6.1

- A worker whose Workflow ends while it holds a claim no longer strands the lane: a finishing worker
  runs `lw release-worker` after its last `--record-only` and before the finish-track step, so another
  worker can claim the lane at once (#104, fixed in #106).
- The advisor consult is a step of the first implementation agent's phase 1, not a trailing rule: after
  it has read the brief and the code it will change and before its first edit it calls the advisor tool
  once, and records `advisor: consulted` or `advisor: not available` in the lane worklog. The "may be
  listed" hedge is gone. A profile with no `advisor`, every other role and every continuation agent
  keep their prompts byte for byte (#107). In run r1211 the first implementation agent called the
  advisor once (`lw metrics`: `advisor.calls` 1); in r1210, with the old wording, it made none.

## 0.6.0

- The `ci` gate no longer stays `pending` for hours when a head never gets a check run or commit status.
  New profile field `ciGraceSecs` (default 300, 0 for no grace): measured from the first time the gate
  saw the head. After it, nothing started passes the gate when `requiredChecks` is empty and fails
  with "no CI started" when it is set. Once any run exists the grace period no longer applies (#76).
- The helper broker serves a whole helper batch (helper agent, deliver agent) before its next take, so
  at an agent cap of 2 a helper answer is no longer queued behind long-polling take agents. The merge
  loop and the broker share one agent counter; at 90% of the Workflow's 1000-agent limit a broker ends
  cleanly and writes a marker with the new `lw retire` verb, which `lw status` shows and `take --requeue`
  clears (#75, #77).
- Merge, brief, deliver, coordination and helper agents no longer inherit the session's effort: each
  role has a default (`low`), and the new profile field `efforts.<role>` overrides it. A helper's own
  `effort` still wins. Prompts are unchanged (#81).
- A track run records the outcomes only its engine decides (`skipped`, `failed`, a lane `stopped`
  before it started) in the lane state, through the barrier agent that already runs once per wave, so
  `lw status` and `lw watch` show them (#80). `docs/profile.md` says which mode skips the dependents of an
  `awaiting_owner` lane (waves) and which keeps them pending (a dependency graph) (#82).
- New run arg `probe` (default true): the workflow that probes the agent types probes every role the
  run uses, and the `run` skill passes `probe: false` to every other workflow of a launch (#87).
- After an implementation agent checkpoints past the first push, a cheap watcher holds its mailbox
  (`lw recv --box impl --peek`) and the session-model continuation starts only when a `review`, `ci` or
  `conflict` message arrives; a `final` while no implementation agent runs is handled by a coordinator
  agent. A lane that merges after one review round now starts one session-model implementation agent (#83, part:
  the measurement is still to do).
- Fewer Bash calls in the lane protocol: the implementation agent's `touched` and `send ready`, and the
  reviewer's round and stage updates, are one call each (#84). The review agent's prompt names the lane
  brief's path when the brief is on (#85, part: the measurement is still to do).
- `lw state --set` and `lw claim` print `touched` as a count, followed by `outside_touches`; the full
  list stays in `state.json` and in a plain `lw state` (#88).

- A `laneModels` rule can carry `advisor`, the project's text for when a lane's first implementation agent
  consults the session's advisor: once, after the brief and before coding, a second time only when stuck.
  Continuation agents and every other agent are told not to call the advisor tool once any rule declares
  one; with no `advisor` no prompt changes. The advisor model is the session's (`/advisor`, `advisorModel`);
  `docs/profile.md` has the cost caveat (#73).
- A lane whose implementation agent exited too often after the first push no longer leaves its review
  agent polling until `maxIdleMin`: a coordinator agent sends the review agent a `blocked` message,
  the review agent returns it, and the lane ends `failed` with the note "implementation agent exited too
  often". A PR that is clean still merges first (#79).
- Optional run metrics: with `"metrics": true` in the profile the CLI appends one JSON line per `lw` call that has
  a `--run`, and one per change of a lane's status, stage, round or pr, to `<state>/<run>/metrics.jsonl`:
  names and ids only. Off by default: no file, same output (#90).
- `lw metrics --run <run> --transcripts <dir> [--compare <run2>]`: a read-only per-role, per-lane and per-model
  token report from the agent transcripts (each response counted once, advisor calls added under their own
  model, turns after a wait and cache misses, thinking tokens), joined with the event log when the run has one.
  A cost is shown only with the new profile field `pricing` (#91).

## 0.5.1

- A worker starts a lane only when the claim answer carries the grant `lw claim` printed for that
  run, worker and epoch, and never on an answer that says `done` or `stop`. Before, a claim agent
  that copied a finished lane's name into its answer made the worker run the merged lane again (#70).
- `lw worktree` refuses a finished lane (always when it is `merged`, otherwise unless a retry set it
  active); the brief step then answers `REFUSED` and the lane ends with its saved status, without an
  implementation agent (#70).
- No state write moves a lane off `merged`: a write with another status keeps `status`, `merge_sha`
  and `pr`, and `lw state`/`lw send` print `kept_merged` and a warning. `lw landed` still records
  `merged` (#70).

## 0.5.0

- New `waitSecs` setting (profile field or run arg, default 270, at most 570): the wait every prompt
  asks for. Workflow subagents' prompt cache lives 5 minutes, so the old fixed 570 s waits made
  most waiting turns rewrite the agent's whole context. The default `waitCalls`/`takeCalls` and the
  merge gate's run count scale with it, so an agent still covers about the same time (#64).
- When the profile names project skills, the prompts that hand them to an agent say that it has no
  MCP tools and does a step naming one with the matching CLI (`gh api` for GitHub), so a profile
  need not translate skills written for an ordinary session (#65).
- New `checkpointCalls` setting (profile field or run arg, default 60): the tool calls after which
  an implementation agent hands over to a fresh one. The profile can also set `maxCheckpoints`
  (#38, part).
- The CLI runs on macOS: a local gate's `timeoutMin` deadline no longer needs GNU `timeout` (on a
  deadline the check's process group is stopped and the gate fails with exit 124, as before;
  `timeoutMin` takes fractions), and a session is stopped and probed without `/proc` or `ps`
  (#63). CI runs `npm run check` on macOS too (#34).
- A local gate check that ends while `lw gate` looks at it is no longer started a second time, and
  a review worktree setup that ends between two calls is recorded instead of run again (#63).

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
