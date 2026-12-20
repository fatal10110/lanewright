// Scenario 61 of the simulation (run alone with
// node --import tsx --test sim/scenarios/61-merge-status-passthrough.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan } from '../harness.ts'

test("61. Merger: a definite status with answered false reaches the lane, not a retry.", async () => {
  const scen: any = {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review', question: '{"pr":7,"head":"abc123"}' }]],
    $mergeResult: { status: 'conflict', answered: false, notes: 'CONFLICT in x.ts' },
  }
  const { w } = await run({ run: 'sim', role: 'merger', plan }, scen)
  assert.deepEqual(w.labels.filter(l => l.startsWith('deliver:')), ['deliver:m1'])
  const d = scen.$delivered.join('\n')
  assert.match(d, /"status":"conflict"/)
  assert.match(d, /CONFLICT in x\.ts/)
  assert.match(d, /abc123/)
  assert.doesNotMatch(d, /"status":"retry"/)
})
