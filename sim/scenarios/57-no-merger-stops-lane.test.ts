// Scenario 57 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/57-no-merger-stops-lane.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, lane, PROFILE, run, within, world } from '../harness.ts'

// #136: a lane reviewed clean whose merge requests find no merge broker (the merger ended) used to
// end failed, and only a relaunch with retry merged it. It ends stopped now, which a plain relaunch
// resumes at its merge; only that lane waits: the worker goes on with its other lanes.
test('57. A lane whose merge requests find no merge broker ends stopped, not failed: its dependent waits for a relaunch, and the worker still runs its other lanes.', async () => {
  // One lane at a time: c starts only after a has ended.
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }, { slug: 'c', issues: [3] }] }
  const w = world(4, { $plan: plan, a: { merges: ['no_merger'] } })
  const res = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, brief: false, lanesPerTrack: 1 }, w.agent, w.parallel, () => {}, () => {}), () => 'graph hang: ' + w.labels.slice(-8).join(' > '))
  const a = res.find((r: any) => r.slug === 'a')
  assert.equal(a.status, 'stopped', 'the review agent followed its prompt: stopped, not failed')
  assert.equal(w.state.a.status, 'stopped')
  assert.equal(w.state.a.notes, 'merge broker not running')
  assert.ok(!res.some((r: any) => r.status === 'failed'))
  assert.ok(!w.labels.includes('impl:b'), 'b waits on a, which has not landed')
  assert.notEqual(w.state.b?.status, 'skipped', 'a stopped dep is resumed by a relaunch, so b is not skipped')
  assert.ok(w.labels.indexOf('impl:c') > w.labels.indexOf('review:a'), 'c started after a ended')
  assert.equal(res.find((r: any) => r.slug === 'c')?.status, 'merged', 'the worker did not take a\'s stop as the run stopping')
})

test('57b. In a wave run too, the lane whose merge requests find no merge broker stops alone: the track goes on with the other lanes and the next wave.', async () => {
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), { ...lane('b', 'A'), deps: ['a'] }, lane('c', 'A')] }, { name: '2', lanes: [lane('d', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan }, { a: { merges: ['no_merger'] } })
  const by = (s: string) => res.find((r: any) => r.slug === s)
  assert.equal(by('a').status, 'stopped')
  assert.equal(w.state.a.notes, 'merge broker not running')
  assert.equal(by('b').status, 'skipped', 'a wave dependent of a lane that did not land is skipped; a relaunch runs it again')
  assert.equal(by('c').status, 'merged', 'the track did not take a\'s stop as the run stopping')
  assert.equal(by('d').status, 'merged', 'the next wave ran')
})
