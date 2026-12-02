// Scenario 22 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/22-graph-resume.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESUME } from '../../src/shared/protocol.ts'
import { run, world, engine, PROFILE } from '../harness.ts'

test("22. Graph resume: a claimed lane's saved state reaches its lifecycle (no new brief, both agents).", async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen = { $plan: plan, a: {} }
  const { res } = await run({ run: 'sim', role: 'worker', worker: 'w1', plan }, scen)
  assert.equal(res[0].status, 'merged')
  const scen2 = { $plan: plan, a: { pr: 100 } }
  const w2 = world(2, scen2)
  w2.state.a = { status: 'active', stage: 'fix', pr: 100, round: 1 }
  const r2 = await engine()({ run: 'sim', role: 'worker', worker: 'w1', plan, profile: PROFILE }, w2.agent, w2.parallel, () => {}, () => {})
  assert.equal(r2[0].status, 'merged')
  assert.ok(!w2.labels.includes('brief:a') && !w2.labels.includes('watch:a'), 'a resumed lane skips the brief and the first-push watch')
  assert.ok(w2.rev.a.prompts[0].includes(RESUME.trim()))
  assert.ok(w2.rev.a.prompts[0].includes('node /plugin/cli/lw.mjs --state /repo-worktrees/.lanewright') && !w2.rev.a.prompts[0].includes('python3 /plugin'), 'agents run the CLI on Node')
  // A graph plan refuses the track role, and a waves plan the worker role.
  await assert.rejects(run({ run: 'sim', role: 'track', track: 'A', plan }, {}), /dependency graph/)
  await assert.rejects(run({ run: 'sim', role: 'worker', worker: 'w1', plan: { tracks: ['A'], waves: [] } }, {}), /needs a dependency-graph plan/)
  // A profile saved before the switch to Node (cli ends in .py) is refused with the rerun hint, before any agent runs.
  const pyw = { $take: [] }
  await assert.rejects(run({ run: 'sim', role: 'worker', worker: 'w1', plan, profile: { cli: '/plugin/cli/old.py' } }, pyw), /profile\.cli \/plugin\/cli\/old\.py is the Python CLI.*lw profile --write/)
})
