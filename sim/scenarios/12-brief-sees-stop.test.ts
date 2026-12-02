// Scenario 12 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/12-brief-sees-stop.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

test("12. A brief agent that sees STOP (or DRAIN) ends the lane before any implementation agent, and the track starts no further lane.", async () => {
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: two }, { $stopBrief: true })
  assert.ok(res.every((x: any) => x.status === 'stopped'), JSON.stringify(res.map((x: any) => x.status)))
  assert.equal(w.labels.filter(l => l.startsWith('impl:')).length, 0)
  assert.equal(count(w, 'brief:b'), 0, 'the next lane never starts')
})
