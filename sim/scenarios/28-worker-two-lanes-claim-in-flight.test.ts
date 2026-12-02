// Scenario 28 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/28-worker-two-lanes-claim-in-flight.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, within, PROFILE, by } from '../harness.ts'

test("28. A worker running two lanes at once: a lane that ends while a claim call is in flight is still reported (engine-only outcomes reach the state only through --done).", async () => {
  const plan = { lanes: [{ slug: 'slow', issues: [1] }, { slug: 'dies', issues: [2] }, { slug: 'after', issues: [3], deps: ['slow'] }] }
  const scen = { $plan: plan, dies: { implDies: true, implDied: false }, slow: { slowWatches: 6 } }
  scen.dies.implDies = true
  const w = world(6, scen)
  const fn = engine()
  const rs = await within(fn({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, slots: 4, restarts: 0, brief: false }, w.agent, w.parallel, () => {}, () => {}),
    () => 'hang: ' + w.labels.slice(-6).join(' > '))
  const r = by(rs)
  assert.equal(r.dies.status, 'failed')
  assert.equal(w.state.dies.status, 'failed', 'the failed lane reached the state through --done')
  assert.equal(r.after.status, 'merged')
})
