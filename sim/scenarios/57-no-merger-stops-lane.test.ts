// Scenario 57 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/57-no-merger-stops-lane.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, PROFILE, within, world } from '../harness.ts'

// #136: a lane reviewed clean whose merge requests find no merge broker (the merger ended) used to
// end failed, and only a relaunch with retry merged it. It ends stopped now: a plain relaunch resumes
// it at its merge, and the worker starts no new lane meanwhile (they would find no merger either).
test('57. A lane whose merge requests find no merge broker ends stopped, not failed: the worker starts no new lane and a relaunch resumes it.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
  const w = world(4, { $plan: plan, a: { merges: ['no_merger'] } })
  const res = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, brief: false }, w.agent, w.parallel, () => {}, () => {}), () => 'graph hang: ' + w.labels.slice(-8).join(' > '))
  const a = res.find((r: any) => r.slug === 'a')
  assert.equal(a.status, 'stopped', 'the review agent followed its prompt: stopped, not failed')
  assert.equal(w.state.a.status, 'stopped')
  assert.equal(w.state.a.notes, 'merge broker not running')
  assert.ok(!res.some((r: any) => r.status === 'failed'))
  assert.ok(!w.labels.includes('impl:b'), 'b waits on a, which has not landed')
  assert.notEqual(w.state.b?.status, 'skipped', 'a stopped dep is resumed by a relaunch, so b is not skipped')
})
