---
name: plan
description: >
  Turn a big piece of work into a lanewright plan: break a spec, design doc, epic, milestone or
  issue list (or a plain description) into tasks with acceptance criteria, group them into lanes
  (one PR each), wire the dependencies and the files each lane touches into a dependency graph,
  validate it, and show it for approval before a run. Use when the user says "plan this",
  "break this down", "split this spec into tasks", "make a lanes plan", "plan the epic", or wants
  to run something big with lanewright and has no plan yet. Not for running a plan (use run).
---

# lanewright: plan

The output is a **dependency-graph plan** that the `run` skill executes with worker workflows.
`<plugin>` is two directories above this file; `lw` is
`node <plugin>/cli/lw.mjs --state <state>`, where `<state>` comes from `lw profile --write`
(the `run` skill, Step 0). The project needs a profile first.

```json
{
  "base": "feat/retries",
  "integrate": "squash",
  "exclusions": "issue #90 (owner decision pending)",
  "lanes": [
    {"slug": "retry-policy", "issues": [101], "touches": ["src/net/retry/"],
     "note": "the policy type and its config"},
    {"slug": "retry-client", "tasks": ["wire the policy into Client.Do", "expose it in ClientOptions"],
     "deps": ["retry-policy"], "touches": ["src/net/client.go"], "labels": ["api"]},
    {"slug": "retry-docs", "tasks": ["document retries in docs/retries.md"], "deps": ["retry-client"],
     "touches": ["docs/"]}
  ]
}
```

## 1. Gather the work

Read everything the user pointed at: the spec or design doc, the epic and its sub-issues
(`gh api repos/<repo>/issues/<issue>` and `/comments`), a milestone's open issues, or their own
description. Read the project's rules (its CLAUDE.md and the profile's `text.env`) so the plan
respects its architecture. Ask only what you cannot settle from the sources; a decision that
belongs to the owner stays out of the plan, as an exclusion.

## 2. Break it into tasks

A task is one verifiable change: what to build, where, and how to tell it is done.

- Give every task acceptance criteria a reviewer can check: a behavior, a test, an output.
- Find where each task lands in the code before you plan it: the files and directories it will
  change go in its lane's `touches` (repo-relative, directories end with `/`; no globs). Look them
  up; do not guess.
- A task that needs a decision, a design or an external input first is a blocker: say so and leave
  it out, or make the deciding work its own earlier lane.
- An existing issue stays an issue (`issues`); new work is a task (`tasks`). If the user wants
  issues filed for new tasks, file them (`gh api repos/<repo>/issues -f title=... -f body=...`,
  with the acceptance criteria in the body) and use their numbers.

## 3. Group tasks into lanes

A lane is one PR, reviewed as one change.

- Combine tasks that change the same function or file for the same reason, or that would conflict
  if they landed separately. Keep a lane small enough to review in one sitting.
- `deps`: a lane that needs another lane's code on the base depends on it. Keep the graph shallow
  and wide: parallel lanes finish sooner than a chain.
- `touches` and `hot`: two lanes whose touches overlap, or that share a `hot` group (a generated
  file, a registry, a golden every lane edits), never run at the same time; the scheduler runs
  them one after the other, and a lane with an open, unmerged PR holds its touches until it lands.
  The paths a lane changes outside its declared touches count as touched once recorded, so declare
  every file a lane will edit (goldens, skills, docs included). Prefer splitting work so lanes touch
  different places.
- `labels`: what the profile's `when` rules match (a gate such as owner approval, extra prompt
  text, the model a lane runs on through `laneModels`). Mark sensitive lanes the way the profile
  expects, and label each lane the way its `laneModels` rules expect.
  When the profile has `executors`, a `laneModels` rule with `implExecutor` or `reviewExecutor` routes the
  lanes its `when` matches to that tool: set the `labels` (or slug) such a rule matches on the lanes whose
  work suits it (well-bounded edits for `implExecutor`), and on no others.
- `fixesBase: true`: the lane repairs a red base branch. While the base is red, it is the only kind
  of new lane that starts, and its own failed checks are fixed like any lane's. Set it only on such a
  lane.
- `urgent: true`: the lane is claimed before the other pending ones; its deps, its overlaps and a
  red base still hold it. Unset: lanes are claimed in plan order.
- `brief: false`: no brief agent for this lane; its implementation agent reads the issues and finds the
  code itself. Unset: the run arg `brief` decides (on by default), and `brief: false` there switches it
  off for every lane, whatever a lane sets.
- `note`: one or two lines the lane's agents read first: the intent, the trap, the boundary with
  the next lane.
- Optional per lane: `implModel`, `reviewModel`, `implEffort`, `reviewEffort`, `gates`, `branch`.
  Leave `implModel`, `reviewModel` and the efforts out when a profile `laneModels` rule already
  covers the lane (a lane's own field wins over the rule); set them only for a lane that needs
  something the rules do not give it.

Plan level:

- `base`: an integration branch for a big change (every lane lands there; one final PR into the
  profile's base). Default: the profile's base.
- `integrate`: `squash` (default), `pr-only` (review and gate, leave PRs open; no deps), or `local`
  (no remote).
- `exclusions`: what agents must not touch (other sessions' work, owner decisions).

## 4. Validate and show it

Save it as `<state>/<run>/plan.json` (pick a short `run` id), then:

```bash
lw validate <state>/<run>/plan.json
lw graph <state>/<run>/plan.json
```

`validate` catches unknown or cyclic deps, bad slugs and branches, and invalid fields. `graph`
prints the levels (what can run in parallel at each step), every pair of lanes that cannot run
together and why, the model and effort each lane runs on (`models`: the lane's own, else the
profile's `laneModels` rule, else its `models`; null is the agent type's model), and a mermaid
diagram. Show the user:

- the mermaid diagram;
- a table of lanes: slug, issues or tasks, deps, touches, labels, model and effort (impl and
  review, from `lw graph`'s `models`; null: the default), note;
- the levels, the longest chain, and the conflicts that serialize lanes;
- the exclusions and anything left out as a blocker.

Revise until the user approves. A chain longer than about four lanes, or a level with one huge
lane, is worth another look.

## 5. Hand over

Once approved, the `run` skill launches it (its Step 3, dependency graph). Suggest the number of
workers from the widest level and the machine (each worker runs `floor(slots / 2)` lanes at a
time).
