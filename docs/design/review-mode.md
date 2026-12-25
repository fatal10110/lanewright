# Design note: `reviewMode` (per-round reviewers, engine-owned merge wait)

Issue [#86](https://github.com/fatal10110/lanewright/issues/86). Status: design only, nothing here
is implemented. `file:line` citations are to `a07f88f`.

**Recommendation: drop** (reasons and the open questions are at the end). The design below is what a
prototype would have to build if the owner decides otherwise.

## The proposed option

A profile field `reviewMode: "long" | "round"`, default `long`, validated by `lw profile` and listed
in `docs/profile.md` next to the other fields. Unset or `long` keeps today's prompts, labels and
agent counts.

- `long`: one review agent for the PR's whole life (today).
- `round`: one review agent per review round, which returns a verdict. The engine runs the lane as a
  sequence of single agents: implement, review, merge wait, and back.

## Today

- The review agent is long-lived and keeps its context between rounds
  (`src/engine/prompts/lane.ts:97`). It starts after the first `ready`
  (`src/engine/lifecycle.ts:230-231`).
- It reads `ready` from the review box (`lane.ts:103`), writes `reviews/r<N>.md` (`lane.ts:114`),
  sends `review` to the implementation agent (`lane.ts:115`), asks for the merge itself
  (`lane.ts:107-109`) and routes every answer (`lane.ts:121-136`).
- The implementation agent hands over after the first `ready` while it has checkpoints left, else it
  waits on `recv` (`lane.ts:17-18`, `MAX_CHECKPOINTS` is 6 by default,
  `src/engine/context.ts:178`). After a checkpoint a Haiku watcher holds its box and a new agent
  starts only for `review`, `ci` or `conflict` (`lifecycle.ts:235-274`).
- The engine knows no round, reviewed head or verdict. A review agent that returns anything but a
  final status or `held` counts as a failure (`lifecycle.ts:276-312`).

## How `round` works

The engine starts exactly one agent at a time, chosen by the previous agent's return:

| step | agent | returns | next |
|---|---|---|---|
| implement or fix | `lw-impl` | `checkpoint` after **every** `ready` | review |
| review round N | fresh `lw-review` | verdict `changes` (after sending `review`) | fix |
| | | verdict `clean` | merge wait |
| | | verdict `unresolved` | end the lane |
| merge wait | `lw-coord` (Haiku) | the routed merge answer | see the table below |

Two changes are required beyond the issue's sketch:

1. The implementation agent must return after every `ready`, not only the first. An agent waiting on
   `recv` holds a slot and a session-model context just as the waiting reviewer does. These
   hand-offs must not count against `MAX_CHECKPOINTS`.
2. The merge wait and routing must be a CLI command (below), because `lw-coord` runs only the
   commands it is given and has no Write tool (`agents/lw-coord.md`).

### State the engine carries between rounds

| state | kept in | today |
|---|---|---|
| next step (`review`, `fix`, `ci-fix`, `conflict`, `merge`) | engine, `state.json` `stage` | `stage` is written by the agents |
| round number N | `state.json` `round`, `reviews/r<N>.md` | same files, plus the reviewer's memory |
| PR number, head of the latest `ready` | `state.json` `pr`, `head` | same, set by the `ready` send (`lane.ts:40`) |
| head to merge (the verdict's reviewed head) | engine, from the verdict | reviewer's memory |
| pending merge request id | engine; after a restart, found on disk | reviewer's memory; `lane.ts:152` after a restart |
| merge requests made (limit 6) | engine | reviewer's memory only (`lane.ts:136`) |
| merge broker errors (limit 6) | the waiting coordinator, returned to the engine | reviewer's memory only (`lane.ts:109`) |
| why the next reviewer starts (`ready`, `head_moved`, `threads_open`, implementation gave up) | engine, in the prompt | reviewer's memory, mailbox |
| failure counts per role, round limit | engine | same (`lifecycle.ts:70-75`) |

The verdict schema is new: `{status: "clean" | "changes" | "unresolved" | "blocked" | "stopped",
round, head, pr_number, summary}`. Today's `REVIEWER_SCHEMA` (`src/engine/agents.ts:58-68`) has
neither a verdict nor a head.

The loop guard of 50 handled exits (`lifecycle.ts:248`) would count every round's normal returns,
so it needs a larger bound or must count only failures and rounds.

### Who asks for the merge and routes the answer

The coordinator asks, as `<lane>/review` so that the pending-request lookup (`lane.ts:152`) and the
delivery label (`src/cli/metrics-report.ts`, `DELIVER_LABEL_RE`) keep working, and above all because
`tellHeld` answers `held` only to the role `review` (`src/cli/basered.ts:61`). It runs one new
command, for example `lw merge-step`, which:

- sets `round` and `stage=merge`, reattaches to a pending request or asks
  (`src/cli/brokers.ts:122`), and waits;
- on an answer, sends the message and sets the state itself, then prints only the status. Free text
  (`notes`) never passes through a model or a shell command line;
- records the routed request id, so running it again is a no-op. `send --once` is not enough: it
  compares only the kind of the box's newest message, read or not (`src/cli/mailbox.ts:212-222`),
  and would drop a second real `ci` failure.

The answer statuses are those of `ANSWERS` (`context.ts:305-306`), the same list the merge agent is
given (`src/engine/prompts/broker.ts:68`). The table adds what a waiter can get outside it:
`base_red`, `held`, `stop`, `pending` and `error`.

| answer | routed by | writes and messages | next |
|---|---|---|---|
| `merged` | command | state `merged` | end step: `final merged`, remove worktrees |
| `merged` on an owner lane (merged outside the run) | command | state `merged` | same |
| `ready`, `pr-only` | command | state `ready` | end step: `final ready` |
| `ready`, owner lane | command | owner-request comment (local: `owner-request.md`) from a template with the full head sha, the gate results in `notes` and `approve <lane> <sha>`; `stage=owner`, `awaiting_owner` | end step |
| `ci_failed` | command | `ci {file, head}` to the implementation box, `stage=ci-fix` | implement; then a delta review (or a resolution review with `reviewCiFixes: false`) |
| `conflict` | command | `conflict {notes}`, `stage=conflict` | implement; then delta or resolution review by `semantic` |
| `threads_open` | fresh reviewer | it triages the threads as a new round (needs judgment), resolves or lists action items. For `closing-refs:` notes the one item is to edit the PR body; the next reviewer sees that item and an unchanged head in `r<N>.md` and returns `clean` without reviewing | fix, or merge wait |
| `head_moved` | fresh reviewer | delta review of the new head | by verdict |
| `awaiting_owner` | command | state `awaiting_owner` | end step |
| `merge_blocked` | command | state `merge_blocked`, `notes` | end step |
| `retry` | engine | none; counts one request | merge wait; after 6 requests, `failed` |
| `base_red` | nobody: the merger returns it to the engine and the request stays open (`broker.ts:85`) | none | the wait stays `pending` |
| `held` (`src/cli/basered.ts:59-76`) | engine | none | `onHeld` (`lifecycle.ts:277-283`), then a new merge wait on the same request, with no reviewer |
| `stop` | engine | no `final` | lane returns `stopped` |
| `pending` (the coordinator's turn cap) | engine | none | another coordinator with the same id; not a failure or a round |
| `error` (merge broker not running) | command retries after `lw pause`, 6 times | `stopped`, `notes=merge broker not running` | lane returns `stopped`, `laneOnly` (`lifecycle.ts:295`) |
| unreadable answer | engine | none | treated as `retry` |

The "end step" already exists: `endIdle` sends the final and removes a merged lane's worktrees
through a coordinator (`lifecycle.ts:240-247`, `src/engine/prompts/coord.ts:43-48`). In `round` mode
it must also remove the review worktree of a lane that did not merge, which the reviewer does today
(`lane.ts:99`). Between rounds the review worktree stays, so its setup runs once.

### What a fresh reviewer reads instead of memory

`reviewerResume` (`lane.ts:146-153`) already rebuilds a reviewer from disk; a round reviewer is that
prompt made the normal path:

- `lw state` for the stage, PR, round and head;
- the `ready` message, by one `recv` of the review box: its `reason` and `semantic` decide between a
  delta and a resolution review (`lane.ts:118-120`), and no state or round file holds them. A
  reviewer started for `head_moved` or `threads_open` has no `ready`; the engine's prompt says why
  it started;
- every `reviews/r<N>.md` (verdict, reviewed head, action items, status of earlier items). The next N
  is the highest plus 1 and the last reviewed head is in the newest file;
- `notes/<n>.json` of the lane. A note that an earlier reviewer consumed is not delivered again by
  `recv`, but `lw note` keeps every note on disk (`mailbox.ts:176-183`);
- the lane brief, the review skill, the profile's review text (each re-read every round);
- the PR, its reviews and threads, including the author's replies (local run: the worklog);
- the diff from the last reviewed head to the new head.

What is lost: why something was not raised, which code was already read and found sound, and any
check result that did not reach a round file. The round file would need two more sections ("checked
and accepted", "checks run") to narrow this. How much review quality this costs is not measured.

Early gates (`lane.ts:112`) stay with the reviewer: each round starts them for its head.

Today the first watcher also drains `no_change` and `blocked` left in the review box by an earlier run
(`src/engine/prompts/coord.ts:8-9`), so that the reviewer's `recv` cannot return them
(`lane.ts:103`). In `round` mode the engine reads those two statuses from the implementation agent's
return (`lifecycle.ts:179`), so the round reviewer takes only `ready` and `note` from the box and
ignores the two kinds. No drain has to move; a retried lane keeps its own (`lifecycle.ts:138-141`).

## Slots per lane

| phase | `long` | `round` |
|---|---|---|
| before the first `ready` | implementation + watcher: 2 | 2, or 1 if the watcher goes |
| review | reviewer + watcher or waiting implementation: 2 | reviewer: 1 |
| fix | implementation + waiting reviewer: 2 | implementation: 1 |
| merge wait | waiting reviewer + watcher or waiting implementation: 2 | coordinator: 1 |

A lane needs one slot only if every phase does. So the watcher before the first `ready`
(`lifecycle.ts:163-228`) must go too: with the implementation agent returning after each `ready`, its
return is the signal. Only then can the default `floor(slots / 2)` (`context.ts:158`, warning at
`context.ts:213`) become `slots` in `round` mode. A workflow runs at most `min(16, CPUs - 2)` agents
(`skills/run/SKILL.md:155`), so at the default `slots: 2` a worker would go from one lane to two.

Removing the watchers also removes the lane's two idle timers: `MAX_IMPL_MIN` before the first push
(`lifecycle.ts:227`) and the reviewer's `MAX_IDLE_MIN` while a fix is under way (`lane.ts:137`).
`lw-impl` has no turn cap. A prototype has to accept that or find another guard.

The agent count changes. `round` mode starts one implementation agent and one reviewer per round,
and at least one coordinator per `clean` verdict (one more per about 57 minutes of waiting,
`context.ts:136-137`; a round that ends in `changes` has none). It drops the `watch:` and
`implwatch:` coordinators, which today also cost one agent per about 57 minutes of their waiting, and
the long-lived reviewer. The net therefore depends on the number of rounds and the length of the
waits; it rises with the rounds. The run limit is 1000 agents (`context.ts:164`).

## Failure and resume cases

| case | handling |
|---|---|
| reviewer dies before its round file | replaced (counts `fails.review`). It may have posted the GitHub review already: check for one on that head before posting |
| reviewer dies after its `recv`, before the round file | the cursor has moved (`src/cli/mailbox.ts:252`), but the message file stays: the replacement runs `lw recv --after 0`, which leaves the cursor alone (`mailbox.ts:247-252`), and takes the newest `ready` |
| reviewer dies after writing `r<N>.md`, before its `review` send or its return | the replacement finds that the newest round file covers the current head and finishes that round instead of waiting: `changes` with `stage` still `review`: send `review`, then return `changes`; `clean` or `unresolved`: record the state if it is missing, then return that verdict. Only a replacement does this, so a `threads_open` reviewer at an unchanged head still triages |
| reviewer dies after sending `review` | state is `stage=fix`; the replacement returns `changes` at once and does not wait |
| `no_change` or `blocked` left in the review box by an earlier run | ignored by the round reviewer (above) |
| implementation agent returns without a `ready` | the reviewer's one `recv` times out on an unchanged head; it says so and the engine restarts implementation, counting a failure |
| coordinator dies after asking | the next one finds the pending request (`lane.ts:152`) and never asks twice |
| coordinator dies while routing | the command is idempotent per request id |
| implementation gives up after the first push | no `blocked` message is needed (`lifecycle.ts:54-57`): the engine tells the next reviewer; `clean` still merges, `changes` ends the lane `failed` |
| the CLI sends `conflict` itself while no implementation agent runs (`src/cli/prhealth.ts:161`) | the merge answer routes it anyway; the next implementation agent may read two `conflict` messages and must treat the second as done |
| note during a merge wait | read by the next agent, if there is one. Same as today after a `merged` answer |
| `stop` | every step returns `stopped`; no `final` |
| relaunch | start one agent by `stage`: `fix`, `ci-fix`, `conflict` start implementation; `review` a reviewer; `merge` checks whether the PR merged, then the merge wait; `impl` implementation, or a reviewer if a PR is open |
| relaunch with the other mode | both modes rebuild from the same files, so a lane can switch |
| owner approval (`<lane>/owner`) | unchanged: merger only |

## Simulation scenarios a prototype needs

New markers go in `src/shared/protocol.ts`; `sim/harness.ts` needs a per-round fake reviewer and a
fake merge wait. Scenarios, from `73` on:

1. `reviewMode` unset and `long`: same prompts, labels and agent count (with the goldens).
2. Clean first round: implement, review, merge wait, end; never two agents of one lane at once.
3. Several fix rounds, more than the checkpoint budget; round limit gives `unresolved`.
4. Every merge answer of the table, including `head_moved`, `threads_open` and `closing-refs` with an
   unchanged head, and the sixth `retry`.
5. Owner lane, `pr-only` and local runs.
6. Coordinator turn cap with a pending request; coordinator death after asking and while routing (two
   `ci` failures in a row both arrive).
7. Reviewer death after its `recv`, after its round file (with a `changes` and with a `clean`
   verdict) and after its `review` send; a stale `blocked` in the review box; implementation return
   without a `ready`; implementation gives up.
8. `held` for a red base; merge broker not running; `stop` at each step, then resume by each stage.
9. A note consumed by an earlier reviewer reaches a later one.
10. Two lanes at `slots: 2` run at the same time and neither stalls.

## Metrics a live comparison reads

On a few similar lanes per mode, same models and `slots`, from `lw metrics --run <a> --compare <b>`
with the event log on:

- wall time: `merge.wall_secs`, `pr_to_merge_secs`, `stage_minutes`, and the run's total wall time
  (from the event log, not a report field);
- lanes per worker: lanes running at once, taken from the claim and end times (not a report field);
- review rounds: `merge.rounds`, `rounds_per_merged_pr`;
- findings per round: count the items in `reviews/r<N>.md` (not a report field);
- tokens and cost: per lane `weighted` and cost, the `review`, `impl` and `coord` role rows,
  `by_round`, `weighted_per_merged_pr`;
- quality: defects first raised in a later round that were present earlier, rebutted findings raised
  again, and fixes needed after merge (all by hand).

A new label such as `mergewait:` must join `LANE_LABEL_PREFIXES` (`metrics-report.ts:208`), or its
cost gets no lane.

## Recommendation: drop

- The token case is small: about $2.50 of $53 review spend, about 1.5% of run cost, before paying for
  fresh reviewers that re-read the prompt, brief, skill and PR every round
  ([measurement](https://github.com/fatal10110/lanewright/issues/86#issuecomment-8006685913)).
- The slot case has a cheaper substitute. The agent cap is per workflow, and parallel PRs already
  come from several worker workflows (`skills/run/SKILL.md:155-157`). Adding a worker adds a lane
  with no code change. The limits that stop more workers from helping (serial merges, checks sharing
  the machine, too few ready lanes, `SKILL.md:183-192`) stop more lanes per worker just the same.
- The price is a second lane lifecycle: a new CLI command, a verdict schema, new prompts and goldens,
  about ten scenarios, every later lifecycle change made twice, and the loss of two idle timers.
- The main risk, re-review quality without memory, is unmeasured.

Revisit if a real run shows that the per-workflow cap limits throughput and more workers cannot make
up for it.

## Open questions for the owner

1. Is there a run where adding workers was not possible or not enough, for example a limit on agents
   across the whole session? This note found none documented and did not test it. A "yes" is the case
   for a prototype.
2. Accept the recommendation and record "drop" on #86?
3. If prototyping instead: may `round` mode drop the two idle timers, or must it keep a guard?
4. If prototyping: is a new `lw` command for the merge wait and routing acceptable, given that the
   issue sketches a Haiku agent doing the routing?
