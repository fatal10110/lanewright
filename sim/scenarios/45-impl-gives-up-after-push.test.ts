// Scenario 45 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/45-impl-gives-up-after-push.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("45. An implementation agent that exits on every restart after its first push ends the lane failed within a few agents: a coordinator tells the review agent, which returns blocked instead of waiting maxIdleMin.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  // The review agent has a finding for the implementation agent (nobody left to fix it).
  const scen1: any = { a: { implGivesUp: true, reviewRounds: 1 } }
  const p1 = await run({ run: 'sim', track: 'A', plan: one, restarts: 2 }, scen1)
  assert.equal(p1.res[0].status, 'failed', JSON.stringify(p1.res[0]))
  assert.equal(p1.res[0].notes, 'implementation agent exited too often')
  assert.equal(count(p1.w, 'impl:a'), 3)
  assert.equal(count(p1.w, 'review:a'), 1)
  assert.equal(count(p1.w, 'giveup:a'), 1)
  assert.deepEqual(scen1.$blocked.map((b: any) => b.reason), ['implementation agent exited too often'])
  assert.equal(p1.w.state.a.status, 'failed', 'the barrier recorded the lane failed')
  assert.equal(p1.w.state.a.notes, 'implementation agent exited too often')
  assert.equal(count(p1.w, 'final:a'), 0, 'the review agent is gone, so no final is sent')

  // The last exit follows the push before the watcher reports it (scenario 13's shape): the review side is told too.
  const p2 = await run({ run: 'sim', track: 'A', plan: one, restarts: 1 }, { a: { implGivesUp: true, reviewRounds: 1 } })
  assert.equal(p2.res[0].status, 'failed', JSON.stringify(p2.res[0]))
  assert.equal(count(p2.w, 'impl:a'), 2)
  assert.equal(count(p2.w, 'review:a'), 1)
  assert.equal(count(p2.w, 'giveup:a'), 1)
})
