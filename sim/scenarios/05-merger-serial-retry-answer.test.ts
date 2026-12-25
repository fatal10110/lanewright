// Scenario 5 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/05-merger-serial-retry-answer.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan } from '../harness.ts'

test("5. Merger: merges run one at a time; an unanswered request gets a retry answer.", async () => {
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }, { id: 'm2', type: 'merge', from: 'n/review' }]],
    $mergeResult: (prompt: string) => ({ status: 'merged', answered: !/lane "n"/.test(prompt), notes: '' }),
  })
  assert.equal(res.handled.length, 2)
  assert.deepEqual(w.labels.filter(l => l.startsWith('deliver:')), ['deliver:m2'])
})
