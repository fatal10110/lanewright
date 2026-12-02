# Run r2 (not for main)

The lanewright plan and profile for run r2: issues #34, #36, #37, #39, #40, #42; #35 is the run itself.
Lanes land straight on `main`; `housekeeping` and `remove-forwarder` are implemented on Sonnet; #34 adds an MIT license.

To launch from a session that has the `lanewright:lw-*` agent types (plugin installed before the session started):

```bash
P=$(ls -d ~/.claude/plugins/cache/lanewright/lanewright/*/ | tail -1)
node $P/cli/lw.mjs profile --write --file .lanewright/runs/r2/profile.json   # state: ../lanewright-wt/.lanewright
LW="node $P/cli/lw.mjs --state ../lanewright-wt/.lanewright"
mkdir -p ../lanewright-wt/.lanewright/r2 && cp .lanewright/runs/r2/plan.json ../lanewright-wt/.lanewright/r2/
$LW validate ../lanewright-wt/.lanewright/r2/plan.json
```

Then follow the `run` skill's Step 3 (dependency graph): a merger, a helper and 2 workers, run id `r2`.
