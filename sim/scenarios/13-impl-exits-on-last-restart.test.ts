// Scenario 13 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/13-impl-exits-on-last-restart.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("13. An implementation agent that exits (or dies) right after its first push, on the last allowed exit, still leaves the lane to the review side, even when its exit beats the watcher.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const p1 = await run({ run: 'sim', track: 'A', plan: one, restarts: 0 }, { a: { implExitsAfterPush: true } })
  assert.equal(p1.res[0].status, 'merged', JSON.stringify(p1.res[0]))
  assert.equal(count(p1.w, 'review:a'), 1)
  const p2 = await run({ run: 'sim', track: 'A', plan: one, restarts: 1 }, { a: { implDies: true, implExitsAfterPush: true } })
  assert.equal(p2.res[0].status, 'merged', JSON.stringify(p2.res[0]))
})
