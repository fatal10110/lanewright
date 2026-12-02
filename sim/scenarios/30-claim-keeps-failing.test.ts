// Scenario 30 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/30-claim-keeps-failing.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("30. A worker whose claim step keeps failing gives up, and releases the claims it may hold (an answer lost on the way) before it finishes, so other workers are not held on them.", async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen: any = { $plan: plan, $claimDown: true }
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan }, scen)
  assert.deepEqual(res, [])
  assert.equal(w.labels.filter(l => l === 'claim').length, 4)
  const coord = w.labels.filter(l => /^(release|finish)/.test(l))
  assert.deepEqual(coord, ['release', 'finish'], 'one agent releases and finishes at the end')
  assert.deepEqual(scen.$coord, ['release w1', 'release w1', 'finish w1'], 'released before finishing')
})
