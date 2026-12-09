// Scenario 4b of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/04b-impl-exits-after-first-push.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("4b. An implementation agent that exits right after its first push is replaced, and the review loop still runs (its exit happens before the loop starts waiting).", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { implExitsAfterPush: true, reviewRounds: 1 } })
  assert.equal(res[0].status, 'merged')
  assert.equal(count(w, 'impl:a'), 2)
  assert.equal(count(w, 'review:a'), 1)
  assert.equal(count(w, 'implwatch:a'), 0, 'an exit that is no checkpoint restarts the agent at once, with no box watcher')
})
