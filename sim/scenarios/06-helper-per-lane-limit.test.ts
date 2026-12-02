// Scenario 6 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/06-helper-per-lane-limit.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("6. Helper broker: a helper's perLane limit is enforced and every request gets an answer.", async () => {
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A', 'B'], waves: [] } }, {
    $take: [[{ id: 'x1', type: 'lookup', from: 'a/impl' }, { id: 'x2', type: 'researcher', from: 'a/impl' }],
      [{ id: 'x3', type: 'researcher', from: 'a/review' }, { id: 'x4', type: 'runner', from: 'b/impl' }]],
  })
  assert.equal(res.served.length, 3)
  assert.equal(w.labels.filter(l => l.startsWith('deliver:')).length, 4)
})
