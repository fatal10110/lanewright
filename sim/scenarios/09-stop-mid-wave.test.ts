// Scenario 9 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/09-stop-mid-wave.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

test("9. STOP mid-wave: the lane that sees it stops, the track starts no further lane, and the next wave never starts.", async () => {
  const four = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A'), lane('n', 'A')] }, { name: '2', lanes: [lane('c', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: four }, { $stop: true })
  const r = by(res)
  assert.ok(Object.values(r).every(x => x.status === 'stopped'), JSON.stringify(res.map((x: any) => x.status)))
  assert.equal(w.labels.filter(l => l.startsWith('impl:')).length, 1, 'only the lane already running starts an implementation agent')
  assert.ok(!r.c, 'wave 2 never starts')
})
