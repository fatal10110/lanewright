// Scenario 4 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/04-dying-agents-replaced-once.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("4. A dying implementation agent (before the first push) and a dying review agent are each replaced once.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { implDies: true, reviewRounds: 2, reviewerDiesAfter: 1 } })
  assert.equal(res[0].status, 'merged')
  assert.equal(count(w, 'impl:a'), 2)
  assert.equal(count(w, 'review:a'), 2)
})
