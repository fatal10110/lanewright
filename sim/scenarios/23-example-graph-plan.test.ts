// Scenario 23 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/23-example-graph-plan.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, example, PROFILE } from '../harness.ts'

test("23. The example graph plan runs to the end on two workers.", async () => {
  const plan = example('plan.graph.json')
  const scen = { $plan: plan }
  const w = world(8, scen)
  const fn = engine()
  const go = (worker: string) => fn({ run: 'sim', role: 'worker', worker, workers: ['w1', 'w2'], plan, profile: PROFILE }, w.agent, w.parallel, () => {}, () => {})
  const rs = (await Promise.all([go('w1'), go('w2')])).flat()
  assert.deepEqual(rs.map(r => r.status).sort(), Array(plan.lanes.length).fill('merged'), JSON.stringify(rs.map(r => [r.slug, r.status])))
  assert.ok(w.labels.filter(l => l.startsWith('impl:')).every(l => /impl:[a-z-]+$/.test(l)))
  const impl = w.labels.indexOf('impl:retry-metrics')
  assert.ok(impl > w.labels.indexOf('review:retry-client') && impl > w.labels.indexOf('review:metrics'), 'a lane starts after all its deps')
})
