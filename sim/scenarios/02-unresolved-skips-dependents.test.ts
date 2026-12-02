// Scenario 2 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/02-unresolved-skips-dependents.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan, by } from '../harness.ts'

test("2. Unresolved after maxRounds; the dependents are skipped.", async () => {
  const { res } = await run({ run: 'sim', track: 'A', plan, maxRounds: 2 }, { a: { reviewRounds: 9 } })
  const r = by(res)
  assert.equal(r.a.status, 'unresolved')
  assert.equal(r.b.status, 'skipped')
  assert.equal(r.c.status, 'skipped')
  assert.equal(r.d.status, 'merged')
})
