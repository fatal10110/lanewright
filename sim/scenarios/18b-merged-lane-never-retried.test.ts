// Scenario 18b of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/18b-merged-lane-never-retried.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("18b. A merged lane is never retried, even when a resume keeps it in the retry list.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('m', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, retry: ['m'], brief: false }, { $status: ['m|merged|merge|100|1'] })
  assert.equal(res[0].status, 'merged')
  assert.equal(res[0].resumed, true)
  assert.ok(!w.labels.some(l => /^(impl|review|drain):m/.test(l)), 'no agent runs for a merged lane: ' + w.labels.join(' '))
})
