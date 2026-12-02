// Scenario 14 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/14-delivery-ack-ids.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan } from '../harness.ts'

test("14. Delivery acknowledgement: every take after the first names the ids of the last take that returned events, so a take whose poller lost its events gets them served again.", async () => {
  const { w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], { $reply: { events: [], timeout: true, stop: false } }, [{ id: 'm2', type: 'merge', from: 'b/review' }]],
  })
  assert.ok(/ --requeue/.test(w.takes[0]) && !/--ack/.test(w.takes[0]), 'the first take re-serves orphans and acknowledges nothing')
  assert.ok(w.takes[1].includes('--ack m1 '), 'the next take acknowledges m1')
  assert.ok(w.takes[2].includes('--ack m1 '), 'a take without events leaves the acknowledgement as it was')
  assert.ok(w.takes[3].includes('--ack m2 '))
})
