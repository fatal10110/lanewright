// Scenario 3 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/03-resume.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan, by, count } from '../harness.ts'

test("3. Resume: finished lanes start nothing; a lane saved past impl starts both agents at once.", async () => {
  const { res, w } = await run({ run: 'sim', track: 'A', plan }, {
    $status: ['a|merged||100|2', 'b|active|fix|101|1', 'n|no_change|||'], b: { pr: 101 },
  })
  const r = by(res)
  assert.equal(r.a.resumed, true)
  assert.equal(count(w, 'impl:a'), 0)
  assert.equal(r.b.status, 'merged')
  assert.ok(!w.labels.includes('watch:b'), 'a resumed review lane skips the first-push watch')
  assert.equal(count(w, 'review:b'), 1)
})
