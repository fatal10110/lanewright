// Scenario 29 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/29-retried-graph-lane-resumes.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESUME } from '../../src/shared/protocol.ts'
import { run, world, engine, PROFILE } from '../harness.ts'

test("29. A retried graph lane resumes from its saved state as active (no new brief, no watcher).", async () => {
  const plan = { lanes: [{ slug: 'b', issues: [1] }] }
  const scen = { $plan: plan, $retry: ['b'], b: { pr: 100 } }
  const w = world(2, scen)
  w.state.b = { status: 'failed', stage: 'fix', pr: 100, round: 3 }
  const rs = await engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, retry: ['b'] }, w.agent, w.parallel, () => {}, () => {})
  assert.equal(rs[0].status, 'merged')
  assert.ok(!w.labels.includes('brief:b') && !w.labels.includes('watch:b'), 'resumed, not restarted')
  assert.ok(w.rev.b.prompts[0].includes(RESUME.trim()) && w.rev.b.prompts[0].includes('N >= 11'), 'the retried lane gets a fresh round budget on top of its rounds')
  await assert.rejects(run({ run: 'sim', role: 'merger', plan }, { $take: [] }), /needs args.workers/)
})
