// Scenario 21 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/21-graph-two-workers.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, within, PROFILE, by } from '../harness.ts'

test("21. Dependency graph: two workers claim lanes from one plan; deps gate, hot lanes never overlap, a lane behind a dep that will not land is skipped, and every worker finishes its track.", async () => {
  const plan = { lanes: [
    { slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] },
    { slug: 'c', issues: [3], hot: ['theme'] }, { slug: 'd', issues: [4], hot: ['theme'] },
    { slug: 'f', issues: [5] }, { slug: 'e', tasks: ['after f'], deps: ['f'] }] }
  const scen: any = { $plan: plan, f: { reviewRounds: 9 } }
  const w = world(8, scen)
  const fn = engine()
  const go = (worker: string) => fn({ run: 'sim', role: 'worker', worker, workers: ['w1', 'w2'], plan, profile: PROFILE, brief: false, maxRounds: 2 }, w.agent, w.parallel, () => {}, () => {})
  const [r1, r2] = await within(Promise.all([go('w1'), go('w2')]), () => 'graph hang: ' + w.labels.slice(-8).join(' > '))
  const all = by([...r1, ...r2])
  for (const s of ['a', 'b', 'c', 'd']) assert.equal(all[s].status, 'merged', s)
  assert.equal(all.f.status, 'unresolved')
  assert.equal(w.state.e.status, 'skipped', 'e waits on f, which will not land')
  assert.ok(!all.e, 'a skipped lane never starts')
  assert.ok(r1.length && r2.length, 'both workers ran lanes')
  assert.ok(w.labels.indexOf('impl:b') > w.labels.indexOf('review:a'), 'b starts after a was reviewed and merged')
  assert.deepEqual(scen.$coord.filter((x: any) => x.startsWith('finish')).sort(), ['finish w1', 'finish w2'])
  assert.ok(!w.labels.some(l => l.startsWith('barrier')), 'no wave barrier in graph mode')
})
