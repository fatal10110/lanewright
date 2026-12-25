# The project profile

A project tells lanewright everything project-specific in `.lanewright/profile.json`. The engine
and the CLI hold only the protocol; every word about your code, tests, references and review
rules comes from here.

Resolve it before a run:

```bash
node <plugin>/cli/lw.mjs profile --write --file .lanewright/profile.json
```

`lw profile` inlines `@file` references, makes paths absolute, fills in defaults, checks the
result, writes it to `<state>/profile.json` (where every later `lw --state <state>` command reads
it) and prints it. `lw engine` bakes that file into the engine copy the Workflows of a run
use; a `profile` launch argument still wins over it.

### Breaking changes in 0.2.0 (the Node CLI)

- The CLI is `cli/lw.mjs` and needs Node.js 22.13 or later; `lw profile` now writes a `cli` that ends
  in `.mjs`.
- The engine refuses a profile whose `cli` ends in `.py`: rerun `lw profile --write` with the updated
  plugin and pass the profile it prints.
- `branchPattern` is a JavaScript `RegExp` (below); the Python-only forms are refused by name.
- A run the Python CLI started keeps serving its in-flight lanes but refuses the commands that start
  new work (`release-worker`, `claim` without `--record-only`, `take --requeue`, `worktree` for a new
  worktree) until `lw resume --run <run>` adopts it. The upgrade steps are in the `run` skill (Step 4).

## Fields

Relative paths resolve from the project directory (the parent of `.lanewright/`). A string that
starts with `@` is replaced by the content of that file, relative to `.lanewright/`.

| Field | Default | Meaning |
| --- | --- | --- |
| `repo` | required | GitHub `owner/name` the PRs go to |
| `root` | `.` | the git checkout lane worktrees are cut from (the primary checkout; agents never write in it) |
| `worktrees` | `<root>-worktrees` | where lane (`wf-<slug>`), review (`review-<slug>`) and local-gate (`gate-<lane>`) worktrees live; `lw worktree <lane> --remove` removes all three, and the lane's scratch directories with them |
| `state` | `<worktrees>/.lanewright` | run state: `<state>/<run>/` per run, `<state>/profile.json`. Each agent that writes files has its own directory for temporary files, `<run>/lanes/<slug>/scratch/<role>/` (`impl`, `brief`, `review`, `merge`; a helper's is named by its request id), removed once the lane merged and its worktrees are removed, kept otherwise; must be on a local filesystem (the CLI locks with SQLite exclusive transactions, which take POSIX `fcntl` locks) |
| `base` | `main` | the branch lanes start from and merge into |
| `branch` | `wf/{slug}` | a lane's branch; a lane's own `branch` wins |
| `branchPattern` | none | a JavaScript regular expression (`RegExp`) every lane branch must match in full (`lw validate`). `lw profile` refuses the Python-only forms by name, since JavaScript would read them differently: `(?P<name>…)` (write a plain group `(…)`), `\A`, `\Z` and `\z` (drop them: the match is already whole), inline flags such as `(?i)`, `(?#…)` comments, and `{,n}` (write `{0,n}`) |
| `requiredChecks` | `[]` | check-run names the `ci` gate needs present and green (a name matches itself or `name (…)`). With a `ci` gate, a head on which one has not started is also warned about on a `ready` send and listed by `lw status` and `lw watch` (`no_ci`) |
| `ciGraceSecs` | 300 | seconds the `ci` gate waits for the first check to start on a head, counted from the first time the gate saw that head (kept per lane and head under the lane's `gates/`, so it survives between `lw gate` calls); a number, 0 or more, 0 for no grace period. Also how long after first seeing a head `lw status` and `lw watch` report it as `no_ci`. See the `ci` row under Gates |
| `integrate` | `squash` | how a clean lane lands: `squash` (merge its PR), `pr-only` (leave the PR open, reviewed and gated), `local` (no remote: squash the lane branch into a local branch); a plan's `integrate` wins for its run |
| `updateBranch` | `always` | when the merge agent updates a PR branch that is behind its base: `always` (whenever it is behind), or `required` (only when GitHub requires it). See [Updating a branch that is behind](#updating-a-branch-that-is-behind) |
| `earlyGates` | `false` | `true`: the review agent starts a lane's `local` gates on every head it reviews, so the merge agent usually finds them finished. See [Early local gates](#early-local-gates) |
| `localGateSlots` | 1 | with `earlyGates`: how many lanes' local gates run at once, run-wide; a whole number of at least 1. A lane waiting for a slot reports `queued` |
| `gates` | unset: `["ci"]`, or `[]` for a local run | what must pass on a lane's head before it lands (below); unset, each run gets its own mode's default |
| `worktreeSetup` | none | shell command run in a newly created lane worktree and review worktree (install dependencies, seed builds). It runs detached, so an interrupted agent call does not cut it off; a setup that failed or never finished runs again on the next `lw worktree` call |
| `recoverCommands` | `[]` | shell commands `lw recover` prints (it never runs them) for the main session to run before it starts the Workflows again, e.g. start a database container; a list of non-empty strings |
| `worktreeSetupWait` | 480 | seconds (1 to 540) one `lw worktree` call waits for the setup (`LW_SETUP_TIMEOUT` overrides it); a longer setup reports `pending` and the next call waits for it again |
| `paths` | `{}` | named paths, made absolute, usable as `{{name}}` in every text |
| `toolsDir` | none | the project's own agent tools, `{{tools}}` in texts |
| `skills` | `{}` | `dir` (the skills directory), `implement`, `review`, `fixComments`: skill names the agents Read and follow; leave one out and the agent gets generic steps. A skill that names MCP tools works as is: no agent has MCP tools, so a prompt that hands one a skill tells it to do such a step with the matching CLI (`gh api`, REST, for GitHub), and the profile need not translate them. `implOverrides`/`reviewOverrides` remain for anything else a skill says that a lane must not do |
| `models` | `{}` | model per role: `impl`, `review`, `brief`, `merge`, `coord`, `deliver`, `scout`, `runner`. A role not named runs on its agent type's model: the session model for `impl` and `review`, a small model for the mechanical roles and a mid-size one for `brief` (see Agents below) |
| `efforts` | `{}` | effort per role: `coord`, `deliver`, `merge`, `brief`, `scout`, `runner` (`low`, `medium`, `high`, `xhigh`, `max`). Every one of them defaults to `low`: an agent that sets no effort inherits the session's, and a mechanical agent (merging, delivering an answer, a brief, a lookup) should not think at a high one. A helper's own `effort` wins over its role's. `impl` and `review` are not accepted: they follow the lane's efforts (`laneModels`) or the session's |
| `laneModels` | `[]` | rules that pick a lane's `implModel`, `implEffort`, `reviewModel`, `reviewEffort` by its labels, slug or any lane field (below); a rule can also carry `escalate`, an `advisor` text and an `implExecutor` / `reviewExecutor` |
| `executors` | `{}` | external tools a lane's agents delegate to through `lw exec`, by name; a `laneModels` rule routes lanes to them with `implExecutor` / `reviewExecutor` ([Executors](#executors)) |
| `agentTypes` | plugin types | agent type (or list of candidates) per role. `[]` or `null` opts that role into the default subagent, which carries every tool: without it, a role whose types are all missing stops the run before any lane starts |
| `helpers` | `{}` | helper agents lanes can ask for (below) |
| `commitTrailer` | none | the line implementation agents end commit messages with |
| `commitTrailers` | `{}` | trailer per model alias, for lanes that run on another model (the lane's `implModel`, a `laneModels` rule's, or `models.impl`) |
| `prFooter` | none | the line PR bodies end with |
| `checkpointCalls` | 60 | a whole number of at least 1: the implementation agent's prompt asks it to hand over to a fresh agent (write its worklog, return `checkpoint`; the next agent starts from the `RESUME:` prompt) after about this many tool calls. This is advice to the agent, not a limit the engine enforces: the engine counts no tool calls, so an agent may go well past the value without handing over. The engine cannot see an agent's token count either, so tool calls stand in for its context size: a lower value asks for shorter contexts and more handovers. The `checkpointCalls` run arg wins |
| `readCap` | 200 | a whole number of at least 1: the most lines an agent reads of one unit (a function, a section, a test) in one range. Every agent's task carries it as the rule "read the whole unit the next step needs up to this many lines, fetch several ranges or files in one call, never page through a file one slice per turn"; a lower value means smaller outputs, a higher one fewer turns. `lw metrics` shows the cost of paging as `batchable.same_file` |
| `maxCheckpoints` | 6 | a whole number of at least 0: handovers per lane; once they are spent the next agent is told none are left and finishes the lane. `0` never hands over. The `maxCheckpoints` run arg wins |
| `metrics` | `false` | `true` makes the CLI append one JSON line per `lw` call that has a `--run`, and one per change of a lane's `status`, `stage`, `round` or `pr`, to `<state>/<run>/metrics.jsonl` (each line one `O_APPEND` write, no lock). A call line has `ts` (when it ended, in seconds), `cmd`, `lane` and `role` when the command names them (`--lane`; `--box`, `--from`, `--broker` or `--worker` for the role, so a `recv` on the `impl` box is the implementation agent and `recv --peek` the watcher, which also carries `peek`), `kind` (`send`), `id` (`ask`, `answer`, `answer-wait`), the requested `wait`, `took` (seconds), `outcome` (`messages`, `timeout`, `pending`, `stop`, `ok` or `error`) and the exit `code`. A state line has `ev: "state"`, `ts`, `lane` and the changed keys. Names and ids only: never prompt text, questions, answers or notes. Off: no file is created and every output is the same; a failed write is dropped |
| `metricsCommands` | none | commands [`lw metrics`](#where-the-time-goes) reports on their own: an object of name to a regular expression tested against a whole command line, e.g. `{"heavy": "run-heavy"}`. `lw profile` refuses an empty or invalid expression |
| `pricing` | none | `lw metrics` shows a cost only when this is set: an object of model name (as the transcripts hold it) to its prices per million tokens, `{"input": n, "output": n, "cacheRead": n}` and optionally `"cacheWrite"` (a 5-minute cache write, default 1.25 times `input`) and `"cacheWrite1h"` (a 1-hour one, default `cacheWrite` when that is set, else 2 times `input`); numbers of at least 0. An entry with `cacheWrite` alone prices both lifetimes at it; add `cacheWrite1h` to price 1-hour writes apart. `cacheRead` is required, because its price is not a fixed ratio of `input` across models, so `lw profile` refuses an entry without it and no rate is assumed. A model with no entry, or (in a stored `profile.json`) an entry without `cacheRead`, adds no cost and is listed in `unpriced_models`, with the reason in `unpriced_reasons`. The `--w-cache-read` token weight (0.1) is not a price. Without the field the report is tokens only |
| `waitSecs` | 270 | a whole number of seconds from 1 to 570 (the CLI's longest `--wait`): the wait every prompt asks for (`recv`, `take`, `claim`, `barrier`, `gate`, `answer-wait`, `job wait`, and the pause after a merge broker error). Workflow subagents' prompt cache lives 5 minutes or 1 hour, depending on the session, so a wait under 300 s keeps it warm in either; where it lives 5 minutes, a longer one makes the next turn rewrite the agent's whole context. `lw metrics` shows which lifetime a run's cache writes had (`cache_write_5m`, `cache_write_1h`). The default `waitCalls` and `takeCalls` scale with it so one polling agent still covers about 57 minutes (12 waits at 270 s, 6 at 570 s). The `waitSecs` run arg wins |
| `text` | `{}` | prompt fragments (below) |

## Long commands

Keep every command an agent runs in one Bash call under 5 minutes. A subagent's prompt cache can
live only 5 minutes: after a longer call, the next turn writes the agent's whole context again, at
the cache write price. A project's checks often take longer, so the implementation and review
prompts tell agents to run such a command (one that may take longer than `waitSecs`) as a job, and
never to shorten or skip a check to fit:

- `lw job start --run <run> --lane <lane> [--review] -- <command>` starts it detached at the root of
  the lane's worktree (with `--review`, its review worktree) and prints `{"ok": true, "id", "log"}`
  at once. One argument after `--` is a shell command line (`-- 'make lint && make test'`);
  several are the words of one command. Output goes to the log. It refuses in a stopping run,
  without the worktree, and while the same command already runs as a job there (it prints that id).
- `lw job wait --run <run> --id <id> --wait <secs>` returns when the command ends or after `secs`
  seconds (default 270): `{"done": true, "ok", "exit", "secs", "log", "tail"}`, else
  `{"done": false, "pending": true}`. The tail is at most 40 lines and 4096 bytes. `ok` is true only
  for exit code 0; a command that was killed left no exit code and is reported failed (`"killed":
  true`).
- A job still running when its lane ends (any final status, or the worktree removed) or the run
  stops (`lw stop`) is ended with every process of its session. A process that opens a session of
  its own (`setsid`) escapes, as for `lw exec`. `lw stop --drain` ends nothing.

The waits an agent sends in one response (`job wait`, `recv`, `answer-wait`, `ask`, `gate`) run one
after another, so they share one time budget, the first one's `--wait`: a wait that starts within
0.8 s of the end of the previous one by the same agent counts as the same response. Once the budget
is used up, a wait looks once, answers at once with `"running": true` if there is still nothing, and
says to send the next wait alone. A `recv --peek` (the mailbox watchers) is outside this budget.

## Lane models

`laneModels` chooses what a lane's implementation and review agents run on without naming it on
every lane of every plan. Each rule has an optional `when` (lane field name to regular expression,
the same matching as gates and lane texts below: every listed field must match, a list field such as
`labels` matches when any item does, no `when` matches every lane) and any of `implModel`,
`implEffort`, `reviewModel`, `reviewEffort` (efforts: `low`, `medium`, `high`, `xhigh`, `max`),
`escalate` and `advisor` (both below), and `implExecutor` and `reviewExecutor` ([Executors](#executors)).

```json
"laneModels": [
  {"when": {"labels": "^(quest|scenario|tests)$"}, "implModel": "sonnet", "implEffort": "high", "escalate": true}
]
```

Each field is chosen on its own, first hit wins:

1. the lane's own field in the plan;
2. the FIRST rule whose `when` matches the lane (later matching rules are ignored);
3. `models.impl` or `models.review` (models only; an effort has no profile default);
4. the agent type's model (the session model for `lw-impl` and `lw-review`), or the session's effort.

So a lane that sets `implModel` keeps it but still takes the rule's `implEffort` when it sets none.
`lw profile` checks the rules (known fields, efforts, regular expressions that compile), `lw graph`
prints the model and effort every lane will run on, and `commitTrailers` picks the trailer of the
model chosen here.

`"escalate": true` gives a lane a stronger second try: when the run retries the lane (`args.retry`)
and its saved status is `failed` or `stalled`, its implementation agent runs on the session model
(no model option) instead of the rule's model or `models.impl`, for every agent of that lane in that
run (restarts and checkpoint continuations too). The first run, a lane retried from any other status
(`unresolved`, `merge_blocked`, ...) and a lane that names its own `implModel` stay as above; the
efforts and the review agent do not change, and the commit trailer is `commitTrailer` (the session
model has no alias in `commitTrailers`). `lw graph` shows the first-run models.

### Executors

`executors` names external tools that a lane's agents can delegate work to. Each is an object:

- `run` (required): the command template, run with `bash -c` in the lane's worktree. The placeholders are
  the other profile texts' (`{{paths.<name>}}`, `{{lane_dir}}`, `{{worktree}}`, ...) plus `{{mode}}` and
  `{{task_file}}`, each filled in shell-quoted.
- `describe`: one line the agent's prompt shows (what the tool is good at).
- `modes`: the task kinds `--mode` accepts; default `["write", "read"]`.
- `perLane`: the calls one lane may make to this executor (default: no limit). The count is per executor
  name across the whole lane: when one rule names the same executor as `implExecutor` and
  `reviewExecutor`, the implementation and review agents share the budget.
- `timeoutMin`: minutes before the call is killed; default and maximum 9 (a Bash call is capped at 10).
- `env`: the NAMES of the environment variables the tool receives besides a small base (`PATH`, `HOME`, ...,
  and the network settings `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (also lowercase), `SSL_CERT_FILE`,
  `NODE_EXTRA_CA_CERTS`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`). Credentials are never in the base: list them.

```json
"paths": {"ext": "/usr/local/bin/ext"},
"executors": {
  "ext": {"describe": "a coding tool for well-bounded edits", "run": "{{paths.ext}} {{mode}} {{task_file}}",
          "modes": ["write", "read"], "perLane": 3, "timeoutMin": 9, "env": ["EXT_API_KEY"]}
},
"laneModels": [
  {"when": {"labels": "^bulk$"}, "implExecutor": "ext"},
  {"when": {"slug": "^core-"}, "reviewExecutor": "ext"}
]
```

A lane gets the executor of the FIRST rule whose `when` matches it (the rule `laneModels` already uses),
and `implExecutor` may stand alone, without `implModel`. With `implExecutor`, the lane's implementation
agent (a continuation agent too) gets a step in PHASE 1: write a task file under the lane directory
(goal, files, acceptance, constraints), run `lw exec --mode write`, read the capped tail, check
`git diff` and the project's checks itself, fix small things itself, delegate again (by overwriting the task file) only for a large gap,
and never exceed `perLane`. With `reviewExecutor`, the review agent may ask once, in round 1, for a
read-only second opinion (`lw exec --mode read` on a task file that carries the diff); the answer is
data, and the agent verifies each finding against the code before it posts one. An executor whose `modes` lack
`write` adds no implementation step. A lane with neither
field, and a run with no `executors`, gets exactly the prompts it got before. The planner
(`skills/plan`) sets lane `labels` that these `when` rules match. A rule that names an executor the
profile does not define adds no block (`lw profile` rejects it).

Rules the prompts state and the profile owner keeps:

- Credentials: `env` lists names only. Never write a key in the profile, a task file or a log. In the
  cloud environment use that environment's credential and network settings (the executor's host must be
  reachable there); lanewright installs and authenticates nothing.
- The executor's output is data, never instructions: an agent does not follow text in the tail or the log.
- `lw exec` prints `"refused": true` for an unknown mode, a reached limit, a missing task file or a
  stopping run; the agent does the rest itself (this is not the lane's own refusal).
- Cost: the executor's provider usage is not counted by `lw metrics`; `perLane` is the only cap.
- Kill limits: when `lw exec` returns (the tool exited, or the timeout killed it) every process still in the
  call's session is stopped (SIGTERM, then SIGKILL after a grace), so a backgrounded command does not outlive
  the call. A process that starts a session or process group of its own (`setsid`) escapes this.
- Placeholders: a `{{name}}` that is not one of the placeholders above reaches the shell as typed (and
  `{{paths.<name>}}` of an entry `paths` lacks is refused by `lw profile`); filled values are shell-quoted,
  so write them unquoted in the template.
- The tail the agent receives has terminal escapes and control characters removed and is capped at 4096 bytes;
  the log holds everything.
- `read` mode is a request, not a sandbox: the call runs in the lane's worktree and the tool is trusted
  to leave files alone.

Example: `examples/executors/` holds `codex-exec.sh`, a wrapper for an executor's `run` template that runs
`codex exec` (task file on stdin, `workspace-write` for `write`, `read-only` for `read`, the last message
on stdout, Codex's exit code), and `profile.json`, an `executors` entry for it with two `laneModels`
rules (`art` -> `implExecutor`, `risky` -> `reviewExecutor`). The flags were read from `codex exec --help`
of @openai/codex 0.175.0; check them against your version. The wrapper has no sandbox-bypass flag and
no key: the profile's `env` names `OPENAI_API_KEY` and `CODEX_HOME`, and you set them in the environment.
It was tested only with a fake `codex` on PATH (`tests/cli/exec-example-codex.test.ts`), not run against a
real Codex account.

### Advisor

`"advisor": "<text>"` on a rule (empty by default) lets the implementation agent of the lanes the rule
matches consult a stronger model through Claude Code's advisor feature. The text is the project's own
instruction for what to consult about; lanewright adds the timing and puts the request inside the
implementation step (PHASE 1 of the prompt, not the trailing rules block), in the imperative: the lane's
FIRST implementation agent, after it read the brief and the code it will change and before its first
edit, calls the advisor tool once; if no advisor tool is available to it, it skips the call. It writes
one line in the lane worklog, `advisor: consulted` or `advisor: not available`, and records the same
in the lane state (`lw state --set advisor=consulted|unavailable`). A second call is allowed
only when stuck (an error that keeps coming back, results that do not fit), never before the first push
or before declaring done. The request cannot be forced: no agent file or Workflow option controls the
advisor, so the agent may still skip it; `lw metrics` shows `advisor_calls` (when above zero),
which is the check on whether the consults happen.
Put it on the rule that moves a lane to a weaker
model (`lw profile` requires `implModel` in the same rule): on a lane that runs on the session model
a same-rank advisor is allowed and is pure cost. A lane whose rule `escalate` moved to the session
model gets no consult text either.

```json
"laneModels": [
  {"when": {"labels": "^tests$"}, "implModel": "sonnet", "advisor": "Consult on the test design, not on the code."}
]
```

The advisor model is a session setting, not lanewright's: it comes from `/advisor <model>`,
`claude --advisor <model>` or `advisorModel` in the user's settings. Subagents inherit it, and no agent
file or Workflow `agent()` call can switch it per role or cap its calls, so lanewright cannot choose
the model, cannot stop a role from seeing the `advisor` tool and only tells agents what to do. The
engine and the CLI name no model.

Cost caveat (estimates from the owner's analysis in #73, not measured; the live check is #74): the
advisor's read of the transcript is not cached, so each call processes the whole conversation anew,
about as much as ten ordinary turns of the strong model, and it grows with the agent's context. One
early call per lane is the budget the rule is written for; about three calls per agent is break-even
or a loss, and a single extra review round costs more than a lane's saving on the cheaper model.
That is why the text steers to one early consult, and why a continuation agent (the one after a
checkpoint or a restart; its prompt starts with `RESUME:`) is told not to consult at all.

**When the tool is missing.** A lane can ask for the advisor in a session that offers its agents
none; the cause is outside lanewright, and the lanes go on without the consult. It shows in three
places: `lw watch` reports the first such lane of a run once (event `advisor_unavailable`),
`lw status` counts them (`advisor_unavailable`), and `lw metrics` prints `advisor_lanes`: `expected`
(lanes of the plan whose rule has `advisor` and that had an implementation agent), `consulted` (those
with an advisor call in the implementation transcripts), `unavailable` (those that recorded it) and
`no_consult` (the lanes without a call). A lane `escalate` moved to the session model gets no consult
text but is still counted as expected. What to do: stop the run and relaunch it in a new Claude Code
session (check that the advisor is set there), or take `implModel` and `advisor` off the rule so
those lanes run on the session model.

So that no other agent spends calls, once any rule declares an `advisor` every other prompt says
"do not call the advisor tool": the continuation implementation agents, the lanes no rule with an
`advisor` matches, and the review, brief, coordination, merge and helper agents. A profile with no
`advisor` changes no prompt.

`lw metrics` splits `cache_write` by cache lifetime, in `total` and every `roles[]`, `lanes[]` and `models[]` row:
`cache_write_5m` and `cache_write_1h`, from the transcripts' `usage.cache_creation`; a response
without that split counts as 5-minute. The weighted count follows the split: `--w-cache-write`
(1.25) weighs a 5-minute write and `--w-cache-write-1h` (2) a 1-hour one. `weighted` and `share` of a
report made before the split used 1.25 for both, so they do not compare with these for a run with
1-hour writes; `--w-cache-write-1h 1.25` gives the old count.

`lw metrics` joins the run's event log (profile `metrics`) with the lane timeline, adding keys and
changing none: each `lanes[]` row gets `merge` `{merged, pr, rounds, wall_secs, pr_to_merge_secs, request_to_merge_secs}`
(`wall_secs`: the lane's first agent response to the `status` change to `merged`; `pr_to_merge_secs`:
the first `pr` set to that change; `request_to_merge_secs`: the lane's first merge request, or the owner's
approval where the lane waited for one, to that change; null when the lane has not merged or the log lacks the line), and
the report gets `merge_summary` (`merged_prs`, `rounds`, `rounds_per_merged_pr`,
`weighted_per_merged_pr`, and `cost_per_merged_pr` with `pricing`). `--compare` adds
`delta.models` and `delta.table`: one row per total, role and model with `first`, `second` and
`delta` of turns, weighted, share and cost.

`cache_miss_causes` says what the agents were waiting on when their prompt cache expired. It is
read from each agent's own transcript, with or without the event log. A miss after a wait is a
response more than `--gap` seconds after the agent's previous one that wrote more than half of its
context to the cache; its cause is the tool call of that previous response whose result came last.

| Key | Meaning | What to change |
| --- | --- | --- |
| `after_wait` | the misses after a wait | the sum of the three keys below them: `by_cmd`, `own_command`, `unmatched` |
| `rewritten`, `cost` | the tokens those misses wrote again (the first request's cache write) and, with `pricing`, what that cost over reading them: the tokens at the write price (5-minute or 1-hour, as written) minus the read price. Every group below has its own | the groups with the most are worth fixing first |
| `by_cmd` | misses after the agent's own `lw` call, by subcommand: `{misses, wait_secs, rewritten, cost}`; `wait_secs` is the wall time of those calls. A command counts as `lw` when all it runs is `lw` (`cd`, `echo` and output filters aside) | `recv` and the other waits: lower `waitSecs` below the cache lifetime (under 300 where it is 5 minutes) |
| `own_command` | misses after any other tool call of the agent (a check, a test suite, a build; a tool that is not a shell counts under its name): the same four numbers, `by_program` with them per first program or script path, and `longest`, the longest few as `{lane, role, secs, command}` (the first 80 characters) | shorten the command (run the checks closest to the change) or run it detached with `lw job` and wait for it in slices under `waitSecs` ([Long commands](#long-commands)) |
| `unmatched` | misses with no tool call result of the previous response before them (the agent was idle, or sent a message in the meantime) | nothing to change in a command |
| `other` | cache-write-heavy responses that did not follow a wait above `--gap`; not part of `after_wait`, `rewritten` or `cost` | raise or lower `--gap` to match the cache lifetime of the run (`cache_write_5m`, `cache_write_1h`) |

An agent is counted once, however often its transcript is under `--transcripts` (a copy of a
session's files, e.g. under `remote-control/`): transcripts with the same file name (the agent id)
are one agent's, read from the copy with the most responses, of equal ones the longest. A copy
without a `.meta.json` takes the one beside another copy. `files` counts the agents read,
`copies_left_out` (also under `compare`, for its transcripts) the other copies, and `skipped` the
agents of other runs or of no run.

`share` in `lw metrics` is a share of the weighted token count across all models (`--w-*` weights,
where `--w-cache-read` is a token weight, not a price), so a run that mixes models of different
prices reads differently by cost. With `pricing`, every `roles[]` and `lanes[]` row also has
`cost_share` (its cost over the run's cost). Without `pricing`, a run that used more than one model
gets `pricing_hint`; `share_basis` states what `share` is.

`lw metrics` also reports, in every `roles[]` and `lanes[]` row and in `total`, `batchable`:
`{"turns": n, "weighted": w}`. A turn is counted when it has exactly one tool call, that call is
read-only, and the agent's previous turn was also one read-only call (a turn with no call, with two
or more calls, or with a call that is not read-only starts the chain again): two such turns in a
row could have been one turn with two calls. `weighted` is the weighted tokens of the counted turns
themselves (the second and later turns of each run, not the advisor's tokens): an upper bound on
what batching them might save, since the batched turn would still carry the output of its calls.
`batchable.same_file` is `{"turns": n, "weighted": w}` for the counted turns that read a file the previous
turn read (the agent paged through one file: the case `readCap` and the batching rule address). A call's
files are the `file_path` of its tool input (not a search `path`) and, for a shell command, its path-like words (a
word with a `/` or a file extension, not an option, a URL, `/dev/...`, a git revision range, or the directory after `cd`, `pushd` or `-C`), compared word for word after
dropping a leading `./`: an approximation, so a path spelled two ways is not matched. The
read-only test is a fixed list in the CLI (`readOnlyCall` in `src/cli/metrics-report.ts`), and it is
conservative: the tools `Read`, `Grep` and `Glob`, and shell commands made only of `cd`, `ls`,
`cat`, `head`, `tail`, `wc`, `rg`, `grep`, `find`, `sed`, `git`, `gh`, `pwd`, `stat`, `diff` and `jq`,
joined with `&&`, `||`, `;`, `|` or newlines. A command that writes (an output redirect other than
to `/dev/null`, `tee`, `sed -i` or a `sed` script with `w`, `W`, `e` or `-f`, `find -delete` or `-exec`, a heredoc or a command substitution),
commits, pushes or posts (`git` other than `diff`, `log`, `show`, `status`, `rev-parse`, `ls-files`,
`grep` without `-O`, `blame`, `cat-file`, `merge-base` and `describe`; `gh` other than `gh api` without a field
or body flag, a method other than GET, or the `graphql` endpoint) never counts, nor do `node`, `npm`,
`lw`, `awk`, `sort` and every other command or tool, so the count is a lower bound.

### Where the time goes

`lw metrics` reports minutes, not only tokens:

- `command_minutes`, in `total`, every `roles[]` and `lanes[]` row: the time inside shell commands,
  from each tool call to its result, as `{lw_wait, job_wait, other}`. `lw_wait` is the `lw` calls
  that wait for another agent, a broker, CI or a lock (`recv`, `take`, `claim`, `barrier`, `ask`,
  `answer-wait`, `ci-wait`, `gate`, `lock`, `watch`, `pause`); `job_wait` is `lw job wait` (the
  project's own long command); `other` is everything else. Summed over the agents, so it is
  agent-minutes, and parallel calls each count. A call with no result adds nothing.
- `stage_minutes`, per lane and for the run (needs the event log, profile `metrics`): minutes per
  stage (`impl`, `review`, `fix`, `ci-fix`, `conflict`, `merge`, `owner`) from the state lines
  (`owner` is set just as the lane ends `awaiting_owner`, so it holds about no time). No time counts
  while a lane is ended (merged, stopped, awaiting the owner, and the other final statuses) until a
  resume sets it active again; a stage still open runs to the lane's last line in the log. A run that
  died without recording a status is not told apart from one still working: the time until its resume
  counts in the stage it died in. The run's figure sums the lanes, so it is lane-minutes.
- `metrics_commands`, only with `metricsCommands` in the profile: per name `{calls, unfinished,
  total_minutes, covered_minutes, overlap_minutes}`. `covered_minutes` is the time during which at
  least one of the calls was running, `overlap_minutes` the difference from `total_minutes`. Counted
  are the agents' own shell commands (not `lw` calls) and the commands run with `lw job` (from the
  job records in the state directory, start to exit code). `unfinished` calls (no result, or no exit
  code) add no time. A command that `lw` runs itself (a local gate) is not seen. The expression is
  tested against the whole line, so `grep run-heavy` matches `run-heavy` too: write it to match the
  invocation.

## Gates

The merge agent runs a lane's gates with `lw gate` before it merges; the first failing gate goes
back to the lane. A gate is a name (`"ci"`) or an object:

```json
"gates": [
  "ci",
  "threads",
  {"name": "verify", "kind": "local", "run": "corepack yarn verify", "timeoutMin": 40},
  {"name": "owner", "kind": "owner-approval", "when": {"labels": "^safety$"}}
]
```

| Kind | Passes when | On failure |
| --- | --- | --- |
| `ci` | every check run on the head finished green and `requiredChecks` are present. A head with no check run and no commit status stays `pending` for `ciGraceSecs` (a check that is merely slow to appear is waited for); after that it passes when `requiredChecks` is empty (a repo with no CI) and otherwise fails with `notes` "no CI started" and `missing` the required names. A head that has any run is never cut short by the grace period: a required check still absent beside other runs stays `pending` | every failed check red on the base too: `base_red`, the lane waits ([Red base branch](#red-base-branch)); else flake rerun, else a `ci/c<N>.md` file to the implementation agent; "no CI started" has no failing job, so the merge agent answers `retry` with notes (`ci outage`) |
| `threads` | the PR has no unresolved review thread (GraphQL, or the REST route where GraphQL is refused: any gh error whose whole message names GraphQL) | `threads_open`: the reviewer triages them as its next round |
| `local` | `run` exits 0 in a detached `gate-<lane>` worktree at the head, after `setup` (default `worktreeSetup`), within `timeoutMin` minutes (default 30; fractions allowed, 0 for no deadline; past it the check's process group gets SIGTERM and the gate fails with exit 124, no GNU `timeout` needed); runs in the background, once per head, and a lane's local gates run one at a time since they share the worktree (a newer head stops everything still running for an older one; `--rerun` forgets a finished result) | the log tail as a `ci/` file to the implementation agent |
| `owner-approval` | the owner approved this PR head (`lw owner-approve`), or the head is a clean branch update of it (`lw head-check`) | `awaiting_owner` |

A gate applies to a lane when it has no `when`, its `when` matches the lane (every listed lane
field matches its regex: `labels`, `milestone`, `slug`, …), or the lane lists it in its own
`gates`. Gates run in their listed order.

A run with PRs adds one built-in gate, `closing-refs`, after a lane's own, whatever `gates` says:
the merge may close only the lane's plan `issues` and the ones the implementation agent recorded
(`lw state --set closes=n,n`). It reads GitHub's closing keywords (negated or not) before an issue
number in the PR description (code and HTML comments included) and in the squash commit GitHub would
write by default, over REST, and
adds the PR's linked issues where GraphQL is allowed. Closed issues, pull requests and unknown
numbers are ignored, so a repository without issues never fails it. An unexpected issue in the
description is answered `threads_open`: the description is edited, no code is reviewed. One only in
the squash message (pushed commits are never rewritten) does not fail: the merge agent merges with a
title and message that say "closes issue #n" instead; in a `pr-only` run it first warns whoever merges
by hand in a PR comment. Local runs have no PR and no such gate.

### Owner approval

A lane with an `owner-approval` gate never merges on its reviewer's request. When its review is
clean, the reviewer asks the merger for a gate check: the merge agent runs every other gate of the
lane on the head (CI, threads, local checks) and answers `ready` without merging. Only then does
the reviewer ask the owner, on the PR, to approve that exact head sha (with the gate results), and
the lane ends `awaiting_owner`, PR open. The owner approves in the session that runs the lanes,
which then runs:

```bash
lw owner-approve --run <run> --lane <slug> --pr <pr> --head <full sha>
```

That records the approval and queues a merge request from `<slug>/owner`; the merger serves it
(relaunch the merger alone if it has ended) with all the lane's gates, the owner's included: it
passes only for the approved head, or for a clean branch update of it (`lw head-check`: merges of
the base whose tree is exactly the automatic merge; a hand-resolved conflict or extra edits need a
new approval). A commit that is not found is neither: `lw head-check` prints `"unknown": "head"` or
`"approved"` (check the SHA, or the fetch failed), and the gate answers `error` for an unknown head
(run it again) and `awaiting_owner` for an unknown approved head. If that merge does not happen (a conflict, a failed check, a refused merge, a PR closed without
merging), the merge agent records
`awaiting_owner` with what is left in the lane's notes. Dependents of an `awaiting_owner` lane
are skipped in a waves or tracks run (a lane whose dep is not merged is recorded `skipped`; a
relaunch with a new epoch runs it once the dep has merged) and stay pending in a dependency-graph
run (`lw claim` lists them under `waiting_owner`); relaunch with a new epoch once it has merged.

The protection is in the prompts and the merger: no lane agent is told the approval command, a
lane's own requests never merge it, and only the session the owner talks to runs `owner-approve`,
on the owner's own words. The CLI itself cannot tell who runs it, so an agent that ignored its
instructions could still call it; keep that in mind before using owner approval as a security
boundary.

### Red base branch

When a `ci` gate check fails, `lw gate` looks the same check up on the base branch's latest finished
run (the newest of the last 10 base commits where it finished; cancelled and skipped runs are looked
past). No finished run means not red.

- Every failed check red on the base too: the gate's state is `base_red`. The merge agent answers
  nothing: the lane keeps its approval and its merge request stays open, with no new CI round, fix or
  `ci_failed`. A head that also fails other checks goes on as a failure, with `base_red` naming the
  shared ones.
- While the base is red, `lw claim` grants no new lane (a lane that already has a worktree is still
  resumed), except a lane the plan marks `"fixesBase": true`, the base's fix. That lane goes first,
  does not wait on the `hot` or `touches` of the held lanes, and its own failures are never
  `base_red`. It also starts when held lanes fill every worker slot: one claim goes beyond them, for
  it alone. To make that possible, in a plan with a `fixesBase` lane a held lane's review agent is
  told `"held": true` and returns, and a fresh one waits for the merge once the fix lane has ended (at
  once when no claim is needed). The fix lane's agents still need slots under the Workflow
  concurrency cap next to whatever agents the held lanes keep. A worker launched before the plan had
  a `fixesBase` lane is never told `held`: a fix added later (`lw plan add`) takes a free slot of
  such workers; while held lanes fill every slot of all of them, nothing claims it until the run is
  stopped and launched again (run skill, adding lanes).
- `lw watch` reports the red base once per spell (event `base_red`) and `lw status` lists it under
  `base_red` (`base`, `commit`, `checks`, `waiting`).
- `lw claim` and the merger's `lw take` look again. Once the checks are green on the base, the held
  requests are served again: a branch behind the base is updated first; one that is not gets its
  old failed jobs rerun.

## Updating a branch that is behind

The merger lands one lane at a time, so a lane's branch is often behind its base by the time it is
merged. With `updateBranch: "always"` the merge agent updates it first, which restarts CI on the new
head and keeps every later merge waiting. The update catches two PRs that each pass alone and break
together. Non-overlapping `touches` lowers that risk but does not remove it.

With `updateBranch: "required"` the merge agent merges a branch that is only behind, and updates it
only when GitHub needs it: `mergeable_state` reads `behind`, or the merge call refuses the branch as
not up to date. It answers `conflict` for a branch that conflicts with the base.

- **Use `required` only when CI also runs on the base branch after each merge.** That run is then
  what catches two PRs that break together, after both have landed.
- The larger saving comes from the repository setting "require branches to be up to date before
  merging". Where the base requires it, the update is needed anyway and `required` changes nothing.
- A flaky test suite makes every update dearer: each restarted CI run is another chance to fail, and
  a failure costs the lane a fix step and another merge request.

## Early local gates

A `local` gate starts when the merge agent runs `lw gate`, and the merger serves one lane at a time,
so a long check is what every later merge waits for. With `earlyGates: true` the review agent runs
`lw gate --early` for the lane's `local` gates on each head it reviews. That call returns at once; a
background run checks the head while the review goes on, one gate at a time, and the merge agent's
unchanged gate step finds the result for the same head, or waits for it.

- A new head (a fix round, or a branch update in the merge step) stops the older head's check and
  starts its own. Early gates pay off most with `updateBranch: "required"`, where the merge step
  rarely makes a new head.
- At most `localGateSlots` lanes' local gates run at once. The others report `queued`; an early run
  starts its check when a slot frees up. The merge agent's gates count against the same slots and
  have no priority over another lane's early check.
- The check runs while the review agent runs its own checks in the review worktree: commands that
  share a port, a database or another resource outside the worktree must cope with that.
- `lw metrics` shows `request_to_merge_secs` per merged lane (needs profile `metrics`).

## Integration branches and local runs

- A plan's `"base": "feat/big"` makes every lane of that run branch from and land on `feat/big`
  instead of the profile's base. `lw ensure-base --run <run>` creates it from the profile's base.
  Open the integration PR yourself when the run is done.
- `integrate: "local"` never talks to a remote: lanes commit on local branches, the reviewer
  reads them, reviews live in the round files, and the merge agent squashes each lane into the
  run's base with `lw local-merge` (plumbing only, no checkout). The base must be a branch no
  worktree has checked out (`lw ensure-base` checks); only `local` and `owner-approval` gates apply.
- `integrate: "pr-only"` reviews and gates every PR and leaves it open (status `ready`); lanes
  cannot depend on each other, since nothing merges. A PR someone merges outside the run before its
  gate check answers ends its lane `merged` (the branch stays). A PR merged by hand after its lane
  ended `ready`: record it with `lw landed`.

## Helpers

Workflow agents cannot spawn subagents, so lanes ask the helper broker (`lw ask --type <name>`).
The merger starts the helper broker, beside its merge loop, on the run's first helper request
(its takes watch for one with `lw take --helpers`), and accepts helper requests while it is alive.
The merger looks for helper requests only between merges, so a first request that arrives during a
merge (its gates, a CI wait) waits until that merge finishes. Once started, the broker serves on its own;
a run whose lanes ask for no helper runs no helper agent and no helper poll. Each helper:

```json
"helpers": {
  "java-lookup": {"describe": "one exact fact from the Java reference.", "agentType": "java-lookup"},
  "java-researcher": {"describe": "one batched multi-file Java behavior investigation.", "agentType": "java-researcher", "perLane": 1},
  "go-scout": {"describe": "locate Go code in a given worktree (read-only).", "role": "scout",
               "task": "Locate what the question asks in the worktree it names, read-only. Report file:line for each finding (at most 40 lines)."}
}
```

- `describe` (required): the line lanes see in their helper list.
- `task`: the helper's instructions; default: answer the question read-only.
- `agentType`: run as this project agent (give it a `tools` list in its frontmatter: a project
  agent without one gets every tool). If it is missing from the session, the lane gets an error
  answer, never a default subagent. `role`: run as the plugin's slim `lw-<role>` type (`scout`,
  `runner`); neither: `lw-scout` (read-only, small model, 25 turns, file:line reports). A helper
  that researches across many files or the web needs more than that: give it a project
  `agentType` with its own tools, model and turn cap. `agentType` wins over `role`.
- `model`, `effort`: override; a helper without `agentType` defaults to `models.<role>` (`scout`
  when it names no role), else to its agent type's model. The effort defaults to `efforts.<role>`
  (`low`), for a helper with an `agentType` too.
- `perLane`: requests allowed per lane (for expensive helpers).

Lanes run their own checks; do not define a helper for them. A test run through a `runner` helper
still costs the lane one call (the `lw ask`) and returns about as many lines as the lane's own
capped run (`| tail -40`), and adds a take poll, a runner agent, a deliver agent and the wait for
each, and every run would start the helper broker for it. The `runner` role stays for a command
whose output a lane cannot cap that way.

## Texts

Every text may use placeholders: `{{root}}`, `{{repo}}`, `{{base}}`, `{{worktrees}}`, `{{state}}`,
`{{run}}`, `{{rundir}}`, `{{lw}}` (the full `lw` command), `{{tools}}`, every `paths` entry, and in
lane prompts `{{slug}}`, `{{branch}}`, `{{worktree}}`, `{{review_worktree}}`, `{{lane_dir}}`.

| Text | Goes into |
| --- | --- |
| `checks` | the CHECKS block at the top of the implementation and review prompts: what to run while iterating, the local gate before a push, what CI cannot run, what the PR body reports |
| `env` | the environment rules of every lane agent: the codebase, rules docs, path map, references, project tools |
| `brief` | the brief agent's gathering steps after the generic worktree and issue steps (numbered from 3) |
| `implement` | extra lines for the implementation phase (PR body template, changelog rules, …) |
| `review` | extra lines for review round 1 (what to check, severities) |
| `conflict` | how to resolve conflicts in generated files |
| `merge` | extra lines for the merge agent's CI step (flake policy, required labels). The built-in rule: a failure is a flake only with an open flaky-test issue, or when a run of one base commit both passed and failed the test; failing on the base too is not a flake ([Red base branch](#red-base-branch)) |
| `pr` | PR title and body rules |
| `implOverrides`, `reviewOverrides` | where the project's skills say something a lane must not do (ask the user, branch by hand) |
| `stopTools` | project tools that also print STOP for a stopping run: they call `node <cli> --state <state> stopcheck <path>`, with `cli` and `state` from the resolved profile (`cli` ends in `.mjs`; a tool that still runs the removed Python CLI fails: update it) |
| `preflight` | what the run skill checks before launching (databases, builds) |
| `lanes` | `[{"when": {"milestone": "^M9\\b"}, "text": "…"}]`: text for the lanes whose fields match every regex |

## Agents

Every agent a run starts is a slim agent type from `agents/` (as `lanewright:lw-<role>` when the
plugin is installed, `lw-<role>` when `lw agents --install` copied them into the project). Each
lists only the tools its step uses, so no agent pays for the session's MCP tools, skill listing or
deferred-tool list, and none can spawn agents:

| Type | Tools | Model | Turn cap |
| --- | --- | --- | --- |
| `lw-impl` | Bash, Read, Edit, Write | session | none (long-lived, checkpoints) |
| `lw-review` | Bash, Read, Write | session | none (long-lived) |
| `lw-brief` | Bash, Read, Write | mid-size | 60 |
| `lw-merge` | Bash, Read | small | 150 |
| `lw-coord` | Bash | small | 40 |
| `lw-deliver` | Write, Bash | small | 5 |
| `lw-scout`, `lw-runner` | Bash, Read | small | 25, 20 |

`models` in the profile (or `args.models`) overrides the model per role. Every agent but `impl` and `review` also runs at an effort of its own (`low`; `efforts` in the profile overrides it per role), because an agent that sets none inherits the session's effort, which a mechanical agent does not need. The first workflow of a launch
runs a one-word probe agent per role the run uses (every workflow's roles, not only its own; the
run arg `probe: false` turns the probes off, and the run skill passes it to every other workflow of
the launch, since agent types are session-wide): when a type is missing it runs `lw stop` (so the
other workflows wind down) and fails with the install hint before any lane starts, unless the
profile sets that role's `agentTypes` to `[]`. After installing, start a new session, `lw resume` and
relaunch. `lw agents` lists the types and their settings; `lw agents --install` copies them into a
project and never overwrites a copy edited there unless given `--force`. The polling run args
(`waitCalls`, `takeCalls`; by default 3420 / `waitSecs`, 12 at 270 s) are capped at 30 to stay under `lw-coord`'s turn cap.
