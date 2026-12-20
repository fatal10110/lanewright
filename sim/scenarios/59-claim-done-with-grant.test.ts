// Scenario 59 of the simulation (run alone with
// node --import tsx --test sim/scenarios/59-claim-done-with-grant.test.ts).
// A claim answer that carries lw claim's grant starts the lane even when the claim agent added
// done: true (#148): a run-ending field an agent adds never beats what the CLI printed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, count, within } from '../harness.ts'

test('59a. A granted claim answer with done: true still starts the lane.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen = {
    $plan: plan,
    $claimTamper: async (n: number, _p: string, fake: () => Promise<any>) => {
      const real = await fake()
      return real.lane ? { ...real, done: true } : real
    },
  }
  const w = world(2, scen)
  const rs = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '2' },
    w.agent, w.parallel, () => {}, () => {}), () => 'hang: ' + w.labels.slice(-6).join(' > '))
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['a', 'merged']])
  assert.equal(count(w, 'impl:a'), 1)
})
