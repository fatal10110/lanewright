# Changelog

## 0.6.10

### Added
- **Each agent gets a scratch directory of its own (#193).** Agents of different lanes used to pick the same
  temporary file names, so one PR opened with another lane's description and a review script was overwritten. The
  implementation, brief, review, merge and helper agents are now each told a directory,
  `<state>/<run>/lanes/<slug>/scratch/<role or request id>/`, as the only place for temporary files, PR bodies,
  scripts and logs. `lw worktree` and `lw take` create it; it is removed with the lane's worktrees after a merge and
  kept otherwise.

### Fixed
- **A base-fix lane starts even when held lanes fill every worker slot (#182).** While the base branch was red, lanes
  waiting for green kept their slots, so with one worker the plan's `fixesBase` lane was never claimed. A review agent
  whose merge request is held now returns `held`, and its worker makes one extra claim, `lw claim --base-fix`, which
  grants only the `fixesBase` lane, only while the base is red, under the usual overlap rules.
- **Simulation scenario 66 no longer depends on how fast `lw` starts (#196).** It failed on slow CI runners.

## 0.6.9

### Added
- **`lw job start` and `lw job wait` run long commands detached (#161, #174; part of #163).** A check or test suite
  that takes longer than one wait now runs in the background and is collected in waits under the prompt cache's
  lifetime, so the agent's cache stays warm. A killed command counts as failed, a second start of a running command
  is refused with its job id, and jobs end with their lane or run. Waits sent in one response (`job wait`, `recv`,
  `answer-wait`, `ask`, `gate`) share one time budget, and the prompts say one wait per response.
- **A red base branch pauses the run instead of failing every lane (#164).** When every failed check of a lane is
  also red on the base, `lw gate` reports `base_red`: the lane keeps its approval and waits, `lw claim` grants no new
  lane except one marked `"fixesBase": true` in the plan, and `lw watch` and `lw status` report it. On green the held
  merges go on. The merge prompt no longer calls a failure that is also on the base a flake. A fix lane needs a free
  worker slot (#182).
- **A `closing-refs` gate refuses a merge that would close an issue outside the lane (#166).** The PR body and the
  squash message may close only the lane's plan issues and the ones it recorded with `lw state --set closes=...`.
  It works with REST only, and the lane prompt now says never to put a closing keyword before an issue that stays open.
- **`lw note` sends an operator message to a running lane (#167).** The note reaches the implementation and review
  agents at their next `recv`; `ready` waits until the implementation agent has handled it. `lw status` shows
  `unread_notes`. A note cannot lift the plan's exclusions, approve a merge or replace a gate.
- **`lw engine` writes an engine copy with the plan and profile baked in (#169).** A launch no longer passes the plan
  and the profile in every Workflow's args. The copy logs the plugin version, the run and a plan hash, launch args
  still win, and `lw status` shows `stale_engine` when the plan changed since. The run skill uses it.
- **Profile field `updateBranch` (#158).** `"always"` (default, as before) or `"required"`: the merge agent updates a
  branch only when GitHub requires it. `docs/profile.md` explains when that is safe.
- **Profile fields `earlyGates` and `localGateSlots` (part of #162).** With `earlyGates`, the review agent starts the
  lane's local gates on every head it reviews, so the merge step usually finds the result ready; `localGateSlots`
  (default 1) caps how many run at once. `lw metrics` gains `request_to_merge_secs` per merged lane.
- **A lane field `brief: false` (part of #157)** skips the brief agent for that lane only.
- **`lw metrics` shows where a run's time goes (#173):** `command_minutes` (inside commands: `lw` waits, job waits,
  the rest), `stage_minutes` per lane and for the run, and, with the new profile field `metricsCommands`, calls and
  minutes per named command with overlaps counted once.
- **An unavailable advisor is reported (#172).** The implementation agent records `advisor=consulted|unavailable` in
  the lane state; `lw watch` reports the first `advisor_unavailable` of a run, `lw status` counts them, and
  `lw metrics` shows `advisor_lanes` (expected against consulted).

### Changed
- **`lw claim` respects the active lanes of other runs in the same state directory (part of #168).** A second run
  beside a running one no longer edits the same files at the same time; `waits_on` names such a holder
  `<run>/<lane>`. With one run, nothing changes.
- **`lw metrics` prices 1-hour cache writes at 2 x input (#171)** and shows `cache_write_5m` and `cache_write_1h`.
  A profile's `cacheWrite` alone still prices both; the new `cacheWrite1h` prices 1-hour writes. `weighted` follows
  the split (new `--w-cache-write-1h`, default 2), so old and new `weighted` and `share` do not compare for runs with
  1-hour writes; `--w-cache-write-1h 1.25` gives the old count. The docs now say the cache lives 5 minutes or 1 hour,
  depending on the session.

### Fixed
- **`head-check` reports a commit it cannot find as `unknown` (#159)** instead of "not an ancestor", so a mistyped
  SHA no longer becomes `head_moved` and costs a review round. `head-check --pr <n>` reads the PR head itself, and the
  merge prompt uses it. `lw gate` now prints a gate's `error` state.
- **`lw metrics` takes a cache miss's cause from the agent's own transcript (#160, #165).** Misses caused by an
  agent's own long command were charged to another role's `recv`. They now count under `own_command`, with the
  longest calls listed; each cause has its rewritten tokens and, with `pricing`, its cost.
- **`lw metrics` counts each agent once (#170)**, however many copies of its transcript the directory holds, and
  reports `copies_left_out`.

## 0.6.8

### Changed
- **`pricing` must now give `cacheRead` for every model (#154).** The report used to assume a cache-read price of
  0.1 x `input`, but current models charge less, so one run came out 14% too expensive. `lw profile` now refuses a
  `pricing` entry without `cacheRead`: add it to existing profiles. A stored profile whose entry lacks it shows that
  model as unpriced, with the reason in `unpriced_reasons`, instead of using an assumed rate. `cacheWrite` keeps
  its default of 1.25 x `input`.

### Fixed
- **`lw metrics` no longer drops implementation agents from their run (#154).** An agent's run came from the first
  `--run` anywhere in its prompt, so a lane brief quoting another tool's `--run` flag moved the agent to a wrong run;
  in three runs this lost about a third of the cost. Only `--run` on an `lw` command line counts now.
- **`lw metrics` no longer lets `share` pass for a cost share (#154).** `share` weighs every model's tokens alike.
  With `pricing` set, each role and lane now also has `cost_share`; `share_basis` says what `share` is, and a run
  that used several models without `pricing` gets a `pricing_hint`.

## 0.6.7

### Fixed
- **A worker no longer finishes early when its claim agent adds `done` to a valid grant (#148).** A claim answer
  whose grant matches the one `lw claim` gave this worker and epoch now starts its lane, even if the agent added
  `done` or `stop`. A worker relaunched with the same epoch also removes its own `tracks/<epoch>/<worker>.finished`
  marker in its release step, so a worker that ended too early can be relaunched without editing the run state.
- **A made-up `stop` in a watch answer no longer stops a worker or a lane (#150).** `lw recv` never prints `stop`
  together with messages, so the engine now ignores `stop` in a watch answer that carries messages, at all three
  watch steps (before the first push, the late watch after a checkpoint, and the implementation mailbox).
- **A merge conflict reaches the lane even when the merge agent did not answer (#149).** When the merge agent's
  result carries a definite status (`conflict`, `ci_failed`, `threads_open`, `head_moved`, `merge_blocked`,
  `awaiting_owner`) but it did not deliver it, the merger now delivers that status instead of `retry`, so the lane
  no longer loops on repeated merge requests. A result with no status still gets `retry`.

## 0.6.6

### Added
- **`readCap` replaces the fixed 80-line read limit (#142).** The prompts told agents to read at most 80 lines at a
  time, so agents paged through one file in small slices, one turn each. A new profile field, `readCap` (default
  200), sets the limit, and every agent's task now says: read the whole unit the next step needs up to that many
  lines, fetch several ranges or files in one call, never page through a file one slice per turn. `lw metrics`
  adds `batchable.same_file`: the batchable turns that read a file the turn before also read.

### Fixed
- **`lw recover` works right after a container restart (#143).** A broker's alive marker now records the
  machine's boot id, and a marker from another boot counts as dead whatever its age. Where no boot id can be read,
  the one-hour age test stays. The refusal and the `--force` help also name the case of workflows your session
  reported stopped by a restart.
- **`lw metrics` no longer reports agents as role `unknown` when their meta file lacks the agent type (#129).**
  The role then comes from the `attributionAgent` field of the agent's transcript. The cause of the missing meta
  after a relaunch is not confirmed.

## 0.6.5

### Added
- **`lw recover` (#130): one command to relaunch a run after its workflows died.** It refuses while a broker looks alive (`--force` overrides), clears the stop, picks the next epoch and prints the Workflow launches in order, with the profile's new `recoverCommands` to run first. It starts nothing itself.
- **`lw watch` shows a merge that was put back (#132).** When a merge agent does not answer or fails, the
  merger answers the lane's request `retry`. `lw watch` now reports that once, as a `merge_retry` event with the
  request id and the reason, so a merge that did not happen no longer looks like an ordinary wait.
- **`lw metrics` answers the next questions about a run (#131).** Each lane now shows whether it merged, its PR,
  its review rounds, its wall time and the time from PR to merge, and a summary gives the merged PRs, the rounds
  and the cost per merged PR. A new `cache_miss_causes` section tells misses after a long wait from other misses
  and names the last `lw` call before each one. `--compare` adds a side-by-side table with the differences for the
  totals, roles and models. The timings need the run's event log (`metrics.jsonl`). Only new fields were added.

### Fixed
- **Merge agents no longer take an issue number for the PR number (#133).** The prompts now write issues as
  "issue #12" and the PR as `<pr>`. A merge agent also handles a PR that someone merged or closed by hand: it reads
  the PR again after the gates, a PR merged outside the run ends the lane merged (so its dependents run), and a PR
  closed without merging ends it `merge_blocked` with that reason.
- **A message typed in the launch turn no longer steers the run's agents (#132).** The Workflow tool shows every
  agent that message as a request that wins over its task; once, a "status" kept a merge agent from merging. Every
  agent's task now opens with a line saying the message was for the main session and does not change the task, and
  the run skill launches or relaunches only in a turn that asks for it.
- **A skipped lane that becomes ready late no longer finds the merger gone (#136).** In a dependency-graph run the
  merger now waits while a worker can still start a skipped lane whose deps have landed. A lane whose merge
  requests still find no merger ends `stopped`, not `failed`: a relaunch resumes it at its merge, and the worker
  goes on with its other lanes meanwhile.
- **`lw metrics` puts more agents under the right lane (part of #129).** Coordinator, take and deliver agents no
  longer show up as made-up lanes, helper agents count for the lane that asked for them, and with an event log
  every lane row has `by_stage` and `by_round`. Agents of a relaunched run can still show up as role "unknown":
  #129 stays open for that.

## 0.6.4

### Fixed
- **A run no longer hangs when a helper agent refuses its commands (#123).** The agent that ends a worker
  sometimes declined to run its bookkeeping commands and answered "nothing to report". The engine took that as
  success, the worker was never marked finished, and the merger kept waiting, in one case for hours. Now the
  agent must report what the last command printed, the engine runs the step once more with a fresh agent when
  that is missing, and then fails the worker with a clear error.
- **The merger also stops on its own when every lane in the plan is finished.** This is the same rule
  `lw watch` uses to say a run has ended. It waits a moment first, so a merge or an owner approval that is
  still in flight is not cut off, and `lw owner-approve` still works afterwards: the run skill starts a new
  merger when the old one has stopped.
- **The same safeguard now covers the other bookkeeping steps (#124).** The worker's release at start, the report
  of a lane that ends while a claim is waiting, the last wave's finish in a waves plan, the delivery of a lane's
  final message, the lane end, the give-up notice, the retry drain, the broker's limit marker and the run-wide
  stop each have to report what their command printed. A missing report means one more try with a fresh agent.
  If a final message still cannot be delivered, the lane stops waiting for it instead of idling for up to four
  hours. A retry drain that fails twice fails the lane, so no agent starts on stale messages.
- The prompts and the `lw-coord` agent now say these commands are the run's own bookkeeping, which the user asked
  for, so a refusal should be rarer to begin with.

## 0.6.3

### Added
- `examples/executors/`: a ready-made executor for the Codex CLI. `codex-exec.sh` runs one task in the lane's
  worktree (`write` mode may edit files, `read` mode is read-only), takes the prompt from the task file and
  prints Codex's last message. `profile.json` shows the matching `executors` entry and two `laneModels` rules.
  The script never turns off the sandbox and holds no key. It was written against Codex CLI 0.175.0; its tests
  use a stand-in for `codex`, and a real call was not tried (#120).

### Changed
- The 0.6.x changelog entries are rewritten in plain language.

## 0.6.2

### Added
- **Executors.** A lane's implementation or review can now be done by an outside tool, such as another
  provider's coding CLI or an image generator, picked by the lane's labels. Describe each tool under
  `executors` in the profile and choose it with `implExecutor` or `reviewExecutor` in a `laneModels` rule.
  Agents call it through the new `lw exec`, which limits how many calls a lane gets, how long each may
  run and which environment variables it sees, and shows the agent only the end of the output. A profile
  without `executors` behaves exactly as before. Details in `docs/profile.md` (#112, #116).
- `lw metrics` now reports `batchable`: how many turns were one read-only lookup right after another,
  and so could have been a single call (#110).

### Changed
- A worker keeps one claim agent waiting instead of starting a new one for every wait, which is cheaper.
  A lane that finishes in the meantime is still reported within one wait (#78).

## 0.6.1

### Fixed
- A worker that stopped while holding a lane no longer leaves the lane stuck: it now hands the lane back,
  so another worker can pick it up at once (#104).

### Changed
- The advisor is now an explicit step of the implementation agent's first phase: after reading the brief
  and the code, before the first edit, it consults the advisor once and notes in the lane's worklog
  whether it did. Before, the wording was optional and the agent usually skipped it (#107).

## 0.6.0

### Added
- `ciGraceSecs` (default 300): how long the CI gate waits for checks to start before it stops waiting.
  Before, a head that never got a check kept the gate pending for hours (#76).
- `efforts.<role>`: sets the effort of the merge, brief, deliver and coordination agents. They now default
  to `low` instead of inheriting the session's effort (#81).
- `probe` run option: only the first workflow of a launch checks that the agent types exist (#87).
- An `advisor` text on `laneModels` rules lets a lane's first implementation agent consult the session's
  advisor. Other agents are told not to call it (#73).
- Run metrics: with `"metrics": true` the CLI logs one line per `lw` call and per lane change to
  `<state>/<run>/metrics.jsonl` (#90). `lw metrics` reads it and the agent transcripts to report tokens
  per role, lane and model; add a `pricing` field to see costs (#91).
- `lw retire`: records that a broker stopped on its own at the agent limit; `lw status` shows it (#77).

### Fixed
- Helper answers no longer wait behind long-polling agents when the agent cap is 2 (#75).
- A review agent no longer polls until its idle limit after the implementation agent gave up: the lane now
  ends `failed` with a clear note (#79).
- Wave and track runs now record skipped, failed and stopped lanes, so `lw status` and `lw watch` show them
  (#80). `docs/profile.md` explains what happens to the lanes that wait on one that needs the owner (#82).

### Changed
- After the first push, a cheap watcher waits for the review instead of a full-price implementation agent.
  A lane that merges after one review round now starts only one such agent (#83).
- Fewer shell calls in the lane protocol (#84); the review prompt points to the lane brief (#85).
- `lw state` and `lw claim` print how many paths a lane touched instead of listing them (#88).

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
