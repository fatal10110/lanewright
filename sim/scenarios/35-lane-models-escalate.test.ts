// Scenario 35 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/35-lane-models-escalate.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by, world, engine, PROFILE } from '../harness.ts'

const profile = {
  laneModels: [
    { when: { labels: '^cheap$' }, implModel: 'model-r', implEffort: 'high', escalate: true },
    { when: { labels: '^fixed$' }, implModel: 'model-r' }],
  commitTrailer: 'Trailer: default',
  commitTrailers: { 'model-r': 'Trailer: rule' },
}
const models = { impl: 'model-d', review: 'model-v' }
// Every implementation agent of the lane (restarts and checkpoint continuations included).
const impls = (w: any, slug: string) => w.models.filter(([l]: any) => l.split('#')[0] === `impl:${slug}`)

test('35. laneModels escalate: a lane retried after a failed or stalled run runs its implementation agent on the session model (no model option, effort kept); a first run, another retried status or a rule without escalate stays on the rule\'s model.', async () => {
  const lanes = [
    lane('first', 'A', { labels: ['cheap'] }),
    lane('f', 'A', { labels: ['cheap'] }),
    lane('s', 'A', { labels: ['cheap'] }),
    lane('u', 'A', { labels: ['cheap'] }),
    lane('n', 'A', { labels: ['fixed'] })]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc: any = { first: {}, f: {}, s: {}, u: {}, n: {} }
  sc.$status = ['f|failed|fix|101|3', 's|stalled|fix|102|2', 'u|unresolved|fix|103|8', 'n|failed|fix|104|1']
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, brief: false, models, retry: ['f', 's', 'u', 'n'] }, sc)
  const r = by(res)
  for (const s of ['first', 'f', 's', 'u', 'n']) assert.equal(r[s].status, 'merged', JSON.stringify(r[s]))
  // First run: the rule's model and effort, and its trailer.
  assert.deepEqual(impls(w, 'first').map(([, m, e]: any) => [m, e]), [['model-r', 'high']])
  assert.ok(sc.first.prompts[0].includes('- Your commit trailer: Trailer: rule'))
  // Retried after failed or stalled: no model option (the session model), the rule's effort, the default trailer.
  for (const s of ['f', 's']) {
    const got = impls(w, s)
    assert.ok(got.length > 0 && got.every(([, m, e]: any) => m === null && e === 'high'), `${s}: ${JSON.stringify(got)}`)
    assert.ok(sc[s].prompts[0].includes('- Your commit trailer: Trailer: default'), `${s}: the session model has no alias trailer`)
    assert.ok(w.models.some(([l, m]: any) => l.split('#')[0] === `review:${s}` && m === 'model-v'), `${s}: the review agent is unaffected`)
  }
  // Retried after unresolved: not escalated. A rule without escalate: not escalated.
  assert.ok(impls(w, 'u').every(([, m]: any) => m === 'model-r'), JSON.stringify(impls(w, 'u')))
  assert.ok(impls(w, 'n').every(([, m]: any) => m === 'model-r'), JSON.stringify(impls(w, 'n')))
})

test('35b. laneModels escalate on the worker path: the claim\'s prev_line carries the saved status, and a retried failed lane runs on the session model.', async () => {
  const plan = { lanes: [{ slug: 'b', issues: [1], labels: ['cheap'] }] }
  const scen = { $plan: plan, $retry: ['b'], b: { pr: 100 } }
  const w = world(2, scen)
  w.state.b = { status: 'failed', stage: 'fix', pr: 100, round: 3 }
  const rs = await engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: { ...PROFILE, ...profile }, models, retry: ['b'] }, w.agent, w.parallel, () => {}, () => {})
  assert.equal(rs[0].status, 'merged')
  const got = impls(w, 'b')
  assert.ok(got.length > 0 && got.every(([, m, e]: any) => m === null && e === 'high'), JSON.stringify(got))
})
