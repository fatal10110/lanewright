// Scenario 63 of the simulation (run alone with
// node --import tsx --test sim/scenarios/63-base-red.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, run, plan as merged, PROFILE } from '../harness.ts'

const args = (plan: any) => ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '1' })

test('63a. The base turns red with one lane waiting to merge and one pending: both land once it is green, with no extra review round.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] }
  const s: any = { $plan: plan, $redAfter: 1, $redClaims: 3, a: { merges: ['base_red', 'merged'] }, b: {} }
  const w = world(2, s)
  const rs = await engine()(args(plan), w.agent, w.parallel, () => {}, () => {})
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status, r.rounds]).sort(), [['a', 'merged', 1], ['b', 'merged', 1]])
  assert.equal(s.$redClaims, 0, 'claims saw the red base before it turned green')
})

test('63b. A lane the plan marks as the base fix is claimed while the base is red.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }, { slug: 'fix', issues: [3], fixesBase: true }] }
  const s: any = { $plan: plan, $redAfter: 1, a: { merges: ['base_red', 'merged'] }, b: {}, fix: {} }
  const w = world(2, s)
  // The fix's own review turns the base green: it landed.
  const agent = async (prompt: string, opts: any = {}) => {
    const res = await w.agent(prompt, opts)
    if (opts.label === 'review:fix') s.$baseRed = false
    return res
  }
  const rs = await engine()(args(plan), agent, w.parallel, () => {}, () => {})
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged'], ['fix', 'merged']])
  assert.ok(w.labels.indexOf('impl:fix') < w.labels.indexOf('impl:b'), 'the fix is claimed before the lane ahead of it in the plan: ' + w.labels.join(' '))
})

test('63c. Merger: a base_red merge result is not delivered; the request served again is merged.', async () => {
  const req = { id: 'm1', type: 'merge', from: 'a/review', question: '{"pr":7,"head":"abc123"}' }
  let calls = 0
  const scen: any = {
    $take: [[req], [req]],
    $mergeResult: () => (++calls === 1 ? { status: 'base_red', answered: false, notes: 'red on main too: unit' } : { status: 'merged', answered: true, notes: '' }),
  }
  const { res, w } = await run({ run: 'sim', role: 'merger', plan: merged }, scen)
  assert.deepEqual(w.labels.filter(l => l.startsWith('deliver:')), [])
  assert.deepEqual(res.handled, ['a: base_red', 'a: merged'])
})
