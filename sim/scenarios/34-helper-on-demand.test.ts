// Scenario 34 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/34-helper-on-demand.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

// The lane whose requests the takes hand out: one the launch plan does not hold would be looked up.
const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const helperLabel = /^(lookup|researcher|scout|runner|deliver):/

test('34a. A run whose lanes ask for no helper starts no helper agent: the merger only watches for one.', async () => {
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.deepEqual(res.handled, ['a: merged'])
  assert.deepEqual(res.served, [])
  assert.deepEqual(w.labels.filter(l => helperLabel.test(l)), [], 'no helper or deliver agent ran')
  assert.ok(w.takes.every(p => p.includes('--broker merge')), 'no helper broker polled')
  const polls = w.takes.filter(p => !/--wait 5(?!\d)/.test(p))
  assert.ok(polls.length >= 2 && polls.every(p => p.includes('--helpers')), 'every merge poll watches for a first helper request')
})

test('34b. A profile without helpers: the merger takes never watch for helper requests.', async () => {
  const { w } = await run({ run: 'sim', role: 'merger', plan, profile: { helpers: {} } }, { $take: [[]] })
  assert.ok(w.takes.length >= 2)
  assert.ok(w.takes.every(p => !p.includes('--helpers')))
})

test('34c. The first helper request starts the helper broker beside the merge loop; it serves the request and ends with the run.', async () => {
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [{ $reply: { events: [], timeout: false, stop: false, helpers: true } }, [{ id: 'm1', type: 'merge', from: 'a/review' }],
      { $reply: { events: [], timeout: false, stop: false, helpers: true } }],
    $helperTake: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }]],
  })
  assert.deepEqual(res.handled, ['a: merged'])
  assert.deepEqual(res.served, ['lookup a/impl'], 'the helper broker the merger started served the request')
  assert.equal(w.labels.filter(l => l === 'lookup:a/impl').length, 1)
  assert.equal(w.labels.filter(l => l === 'deliver:h1').length, 1, 'its answer was delivered')
  const merge = w.takes.filter(p => p.includes('--broker merge') && !/--wait 5(?!\d)/.test(p))
  assert.ok(merge[0].includes('--helpers') && merge[0].includes('helpers fields'), 'the first merge poll watches for helper requests')
  assert.ok(merge.slice(1).every(p => !p.includes('--helpers')), 'while the helper broker runs, the merge polls stop watching')
  const helper = w.takes.filter(p => p.includes('--broker helper'))
  assert.ok(helper.length >= 2, 'the helper broker polled until the run stopped')
  assert.ok(helper[0].includes('--requeue'), 'its first take re-serves what an earlier helper broker took')
})
