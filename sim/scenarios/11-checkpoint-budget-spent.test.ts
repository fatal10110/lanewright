// Scenario 11 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/11-checkpoint-budget-spent.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("11. Once the checkpoint budget is spent, the next agent is told none are left, so it finishes the lane instead of burning the restart budget.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa: any = { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 1 }, { a: sa })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.equal(count(w, 'impl:a'), 2, 'one checkpoint -> two implementation agents')
  assert.ok(count(w, 'implwatch:a') >= 1, 'the second one starts on the review message, after a watcher held the box')
  assert.ok(sa.prompts[1].includes('CHECKPOINTS: none are left'))
  const s0 = { ckptWhenAllowed: true }
  const r0 = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 0 }, { a: s0 })
  assert.equal(r0.res[0].status, 'merged', JSON.stringify(r0.res[0]))
  assert.equal(count(r0.w, 'impl:a'), 1, 'maxCheckpoints: 0 never hands over')
  const ra = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 1 }, { a: { ckptAlways: true } })
  assert.equal(ra.res[0].status, 'failed', 'a checkpoint past the budget counts as an early exit')
  assert.equal(count(ra.w, 'impl:a'), 2)
})
