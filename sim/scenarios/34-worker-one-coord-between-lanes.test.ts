// Scenario 34 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/34-worker-one-coord-between-lanes.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

const COORD = /^(release|claim|final|finish|drain)(:|$)/
const ofLane = (slug: string) => (l: string) => !COORD.test(l) && l.split(':')[1]?.split('#')[0] === slug

test('34. One coordinator agent runs between two lanes of a worker: the claim of the next lane delivers the final of the last one and reports it with --done.', async () => {
  // a's review agent merges without reaching the impl box, so only the engine's final ends impl:a.
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
  const scen: any = { $plan: plan, a: { reviewNoFinal: true } }
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, brief: false }, scen, 4)
  const r = by(res)
  assert.equal(r.a.status, 'merged')
  assert.equal(r.b.status, 'merged')
  assert.equal(r.a.summary, 'done a', 'impl:a ended on the final the claim delivered, and the worker waited for it')

  const lastA = w.labels.findLastIndex(ofLane('a'))
  const firstB = w.labels.findIndex(ofLane('b'))
  assert.ok(lastA >= 0 && firstB > lastA, 'b starts after a')
  assert.deepEqual(w.labels.slice(lastA + 1, firstB).filter(l => COORD.test(l)), ['claim'], 'one coordinator agent between the lanes')
  assert.deepEqual(w.labels.filter(l => COORD.test(l)), ['release', 'claim', 'claim', 'claim', 'finish'], 'coordinator agents per run')

  const claimB = scen.$claimPrompts[1]
  const fin = claimB.indexOf('--lane a --box impl --kind final --once')
  assert.ok(fin > 0 && fin < claimB.indexOf(' claim --run'), 'the final goes out before the claim')
  assert.match(claimB, /--done a=merged/)
})

test('34b. Finals no claim carries: a lane that ends while no claim can follow gets its own final agent, and the finish agent delivers the rest with the record, the release and finish-track.', async () => {
  // Two lanes at once; every claim after the second fails, so the worker gives up.
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] }
  const scen: any = { $plan: plan, $claimDownAfter: 2, a: { slowWatches: 6, reviewNoFinal: true }, b: { reviewNoFinal: true } }
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, brief: false, slots: 4 }, scen, 6)
  const r = by(res)
  assert.equal(r.a.status, 'merged')
  assert.equal(r.b.status, 'merged')
  assert.equal(r.a.summary, 'done a')
  assert.equal(r.b.summary, 'done b')
  assert.deepEqual(w.labels.filter(l => l.startsWith('final:')), ['final:b'], 'b could not wait for a claim')
  assert.equal(w.labels.filter(l => l === 'finish').length, 1)
  const end = scen.$finishPrompts[0]
  const at = (s: string) => end.indexOf(s)
  assert.ok(at('--lane a --box impl --kind final --once') > 0, 'the finish agent delivers a\'s final')
  assert.ok(at('--lane a --box impl') < at('--record-only') && at('--record-only') < at(' release-worker ') && at(' release-worker ') < at(' finish-track '), 'final, record, release, finish, in order')
  assert.match(end, /--done (a=merged,b=merged|b=merged,a=merged) /)
  assert.deepEqual(scen.$coord, ['release w1', 'release w1', 'finish w1'])
  assert.equal(w.state.a.status, 'merged')
})
