// Scenario 39 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/39-helper-answer-before-next-take.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

const plan = { tracks: ['A'], waves: [] }
const more = { $reply: { events: [], timeout: false, stop: false, helpers: true } }

test('39a. At an agent cap of 2 the helper batch (helper agent and deliver agent) runs before the helper broker\'s next take: the take agents, which poll for an hour, never hold both slots while an answer waits.', async () => {
  const scen: any = {
    // The merge take polls (holds a slot) until the answer is delivered; so does every later helper take.
    $holdTakeUntil: 'deliver:h1',
    $take: [more],
    $helperTake: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }]],
  }
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, scen, 2)
  assert.deepEqual(res.served, ['lookup a/impl'])
  const after = w.labels.slice(w.labels.indexOf('lookup:a/impl') + 1)
  const deliver = after.indexOf('deliver:h1')
  const nextTake = after.findIndex(l => l.startsWith('take'))
  assert.ok(deliver >= 0, 'the answer was delivered')
  assert.ok(nextTake < 0 || deliver < nextTake, `deliver:h1 runs before the next take: ${after.join(' > ')}`)
})

// A guard for the denied path: the denial's deliver agent is queued before the next take in any case (it is not
// chained behind a helper agent), and the batch now awaits it.
test('39b. A denied helper request (per-lane limit) is delivered before the next take too.', async () => {
  const scen: any = {
    $holdTakeUntil: 'deliver:h2',
    $take: [more],
    $helperTake: [[{ id: 'h1', type: 'researcher', from: 'a/impl' }, { id: 'h2', type: 'researcher', from: 'a/impl' }]],
  }
  const { w } = await run({ run: 'sim', role: 'merger', plan }, scen, 2)
  const first = w.labels.indexOf('deliver:h2')
  assert.ok(first >= 0, 'the denial was delivered')
  const takes = w.labels.map((l, i) => l.startsWith('take') ? i : -1).filter(i => i >= 0)
  const helperFirst = w.takes.findIndex(p => p.includes('--broker helper'))
  assert.ok(helperFirst >= 0)
  const afterBatch = takes.filter(i => i > w.labels.indexOf('researcher:a/impl'))
  assert.ok(afterBatch.every(i => i > first), 'no take started between the helper run and the denial\'s delivery')
})
