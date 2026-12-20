// Scenario 60 of the simulation (run alone with
// node --import tsx --test sim/scenarios/60-watch-stop-with-messages.test.ts).
// A watch answer carrying messages and stop: true (lw recv never prints both) does not stop the
// worker (#150): the messages are handled and the lane finishes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, count, within } from '../harness.ts'

test('60a. A watch answer with messages and stop: true, and no STOP file, does not stop the lane.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen = {
    $plan: plan,
    $watchTamper: async (_p: string, real: () => Promise<any>) => {
      const r = await real()
      return r.messages.length ? { ...r, stop: true } : r
    },
  }
  const w = world(2, scen)
  const rs = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '2' },
    w.agent, w.parallel, () => {}, () => {}), () => 'hang: ' + w.labels.slice(-6).join(' > '))
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['a', 'merged']])
  assert.equal(count(w, 'impl:a'), 1)
})
