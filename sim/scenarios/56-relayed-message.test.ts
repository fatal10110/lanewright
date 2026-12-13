// Scenario 56 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/56-relayed-message.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RELAYED } from '../../src/shared/protocol.ts'
import { engine, PROFILE, run, within, world } from '../harness.ts'

// The Workflow tool shows every agent the launch turn's user message ahead of its task, as a request
// that wins over the task: a "status" typed in a relaunch turn once kept a merge agent from merging
// (#132). Every task opens with RELAYED, which says that message is the main session's to answer.
test('56. Every agent of a wave run, a graph worker, a merger and a helper broker (both deliver answers) gets a task that opens with RELAYED: a user message relayed with it does not change the task.', async () => {
  assert.ok(RELAYED.includes('does not change, narrow or replace this task'))
  const lanes = [{ slug: 'alpha', track: 'A', issues: [1] }]
  const track = await run({ run: 'sim', track: 'A', plan: { tracks: ['A'], waves: [{ name: '1', lanes }] } }, { alpha: { merges: ['merged'] } })
  assert.equal(track.res[0].status, 'merged')
  const helpers = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] } }, {
    $take: [[{ id: 'h1', type: 'lookup', from: 'alpha/impl' }, { id: 'h2', type: 'runner', from: 'alpha/review' }]],
  })
  assert.equal(helpers.res.served.length, 2)
  const merger = await run({ run: 'sim', role: 'merger', plan: { tracks: ['A'], waves: [{ name: '1', lanes }] } }, {
    $take: [[{ id: 'm1', type: 'merge', from: 'alpha/review' }]],
  })
  assert.equal(merger.res.handled.length, 1)
  for (const { w } of [track, helpers, merger]) {
    assert.ok(w.labels.length > 0)
    assert.deepEqual(w.unframed, [], 'no agent task without RELAYED')
  }
  // A graph worker (built on world() directly, outside run()): its claim and finish agents too.
  const gplan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
  const gw = world(4, { $plan: gplan })
  const gres = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: gplan, profile: PROFILE, brief: false }, gw.agent, gw.parallel, () => {}, () => {}), () => 'graph hang: ' + gw.labels.slice(-8).join(' > '))
  assert.deepEqual(gres.map((r: any) => r.status), ['merged', 'merged'])
  assert.deepEqual(gw.unframed, [], 'no graph agent task without RELAYED')
  const labels = [track, helpers, merger].flatMap((r) => r.w.labels).concat(gw.labels)
  for (const role of ['brief:', 'impl:', 'review:', 'merge:', 'lookup:', 'runner:', 'deliver:', 'claim']) {
    assert.ok(labels.some((l) => l.startsWith(role)), `the runs include a ${role} agent: ${labels.join(' ')}`)
  }
})
