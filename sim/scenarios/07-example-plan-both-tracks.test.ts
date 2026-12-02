// Scenario 7 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/07-example-plan-both-tracks.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, example } from '../harness.ts'

test("7. The example plan runs on both tracks.", async () => {
  const ex = example('plan.example.json')
  for (const track of ex.tracks) {
    const { res } = await run({ run: 'sim', track, plan: ex }, {})
    assert.ok(res.length > 0 && res.every((r: any) => r.status === 'merged'), track + ': ' + JSON.stringify(res.map((r: any) => r.status)))
  }
})
