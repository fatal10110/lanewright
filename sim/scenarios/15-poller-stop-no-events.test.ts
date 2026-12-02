// Scenario 15 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/15-poller-stop-no-events.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan } from '../harness.ts'

test("15. A poller that reports stop with no events is checked once; an unconfirmed stop keeps serving.", async () => {
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [{ $reply: { events: [], stop: true } }, { $reply: { events: [], timeout: true, stop: false } }, [{ id: 'm1', type: 'merge', from: 'a/review' }]],
  })
  assert.equal(res.handled.length, 1, 'the merge after an unconfirmed stop is still served')
  assert.equal(w.labels.filter(l => l === 'take:confirm-stop').length, 2, 'one check per stop report (the final stop is confirmed too)')
})
