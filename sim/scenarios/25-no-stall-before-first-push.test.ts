// Scenario 25 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/25-no-stall-before-first-push.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("25. Before the first push the implementation agent is working: no stall until maxImplMin, even after many watcher timeouts.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const ok = await run({ run: 'sim', track: 'A', plan: one, brief: false, maxIdleMin: 60 }, { a: { slowWatches: 8 } })
  assert.equal(ok.res[0].status, 'merged', 'eight watcher timeouts (76 min) under maxIdleMin 60 are not a stall')
  const stall = await run({ run: 'sim', track: 'A', plan: one, brief: false, maxImplMin: 100 }, { a: { slowWatches: 50 } })
  assert.equal(stall.res[0].status, 'stalled', 'maxImplMin still bounds it')
})
