# The project profile

A project tells lanewright everything project-specific in `.lanewright/profile.json`. The engine
and the CLI hold only the protocol; every word about your code, tests, references and review
rules comes from here.

Resolve it before a run:

```bash
python3 <plugin>/cli/lw.py profile --write --file .lanewright/profile.json
```

`lw profile` inlines `@file` references, makes paths absolute, fills in defaults, checks the
result, writes it to `<state>/profile.json` (where every later `lw --state <state>` command reads
it) and prints it. The printed JSON is the `profile` argument of every Workflow of the run.

## Fields

Relative paths resolve from the project directory (the parent of `.lanewright/`). A string that
starts with `@` is replaced by the content of that file, relative to `.lanewright/`.

| Field | Default | Meaning |
| --- | --- | --- |
| `repo` | required | GitHub `owner/name` the PRs go to |
| `root` | `.` | the git checkout lane worktrees are cut from (the primary checkout; agents never write in it) |
| `worktrees` | `<root>-worktrees` | where lane (`wf-<slug>`) and review (`review-<slug>`) worktrees live |
| `state` | `<worktrees>/.lanewright` | run state: `<state>/<run>/` per run, `<state>/profile.json` |
| `base` | `main` | the branch lanes start from and merge into |
| `branch` | `wf/{slug}` | a lane's branch; a lane's own `branch` wins |
| `branchPattern` | none | a regex every lane branch must match (`lw validate`) |
| `requiredChecks` | `[]` | check-run names that must be present and green before a merge (a name matches itself or `name (…)`) |
| `worktreeSetup` | none | shell command run in a newly created lane worktree and review worktree (install dependencies, seed builds). It runs detached, so an interrupted agent call does not cut it off; a setup that failed or never finished runs again on the next `lw worktree` call |
| `worktreeSetupWait` | 480 | seconds one `lw worktree` call waits for the setup; a longer setup reports `pending` and the next call waits for it again. Keep it under the agents' Bash timeout (600 s) |
| `paths` | `{}` | named paths, made absolute, usable as `{{name}}` in every text |
| `toolsDir` | none | the project's own agent tools, `{{tools}}` in texts |
| `skills` | `{}` | `dir` (the skills directory), `implement`, `review`, `fixComments`: skill names the agents Read and follow; leave one out and the agent gets generic steps |
| `models` | `{}` | model per role: `impl`, `review`, `brief`, `merge`, `coord`, `deliver`, `scout`, `runner`. A role not named runs on the session model, so name cheap models for `merge`, `coord`, `deliver`, `scout`, `runner` and `brief` |
| `agentTypes` | plugin types | agent type per role; `null` runs that role on the default subagent |
| `helpers` | `{}` | helper agents lanes can ask for (below) |
| `commitTrailer` | none | the line implementation agents end commit messages with |
| `commitTrailers` | `{}` | trailer per model alias, for lanes that run on another model (`implModel`) |
| `prFooter` | none | the line PR bodies end with |
| `text` | `{}` | prompt fragments (below) |

## Helpers

Workflow agents cannot spawn subagents, so lanes ask the helper broker (`lw ask --type <name>`).
Each helper:

```json
"helpers": {
  "java-lookup": {"describe": "one exact fact from the Java reference.", "agentType": "java-lookup"},
  "java-researcher": {"describe": "one batched multi-file Java behavior investigation.", "agentType": "java-researcher", "perLane": 1},
  "go-scout": {"describe": "locate Go code in a given worktree (read-only).", "role": "scout"},
  "runner": {"describe": "run scoped test or lint commands and return a compressed result.", "role": "runner",
             "task": "Run the commands the question lists in the worktree it names, through {{tools}}/heavy. Refuse a full-suite command. Report pass/fail, failing tests and the first error lines (at most 60 lines)."}
}
```

- `describe` (required): the line lanes see in their helper list.
- `task`: the helper's instructions; default: answer the question read-only.
- `agentType`: run as this project agent; `role`: run as the plugin's slim `lw-<role>` type
  (`scout`, `runner`); neither: the default subagent.
- `model`, `effort`: override; a `role` helper defaults to `models.<role>`.
- `perLane`: requests allowed per lane (for expensive helpers).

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
| `merge` | extra lines for the merge agent's CI step (flake policy, required labels) |
| `pr` | PR title and body rules |
| `implOverrides`, `reviewOverrides` | where the project's skills say something a lane must not do (ask the user, branch by hand) |
| `stopTools` | project tools that also print STOP for a stopping run (they call `lw stopcheck <path>`) |
| `preflight` | what the run skill checks before launching (databases, builds) |
| `lanes` | `[{"when": {"milestone": "^M9\\b"}, "text": "…"}]`: text for the lanes whose fields match every regex |
