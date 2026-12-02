// Scenario 34 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/34-landed-lane-unblocks-dependents.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE } from '../harness.ts'

test("34. A lane recorded by `lw landed` (merged by hand) unblocks its skipped dependent on the next claim.", async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
  const w = world(2, { $plan: plan })
  // The state `lw landed` leaves: a merged with its merge sha, b skipped while a was merge_blocked.
  w.state.a = { status: 'merged', pr: 100, merge_sha: 'abc123', notes: 'PR #100 merged outside the run (lw landed)' }
  w.state.b = { status: 'skipped' }
  const rs = await engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '2' }, w.agent, w.parallel, () => {}, () => {})
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['b', 'merged']])
  assert.ok(!w.labels.some(l => /^(impl|review):a/.test(l)), 'the landed lane is not run again: ' + w.labels.join(' '))
  assert.ok(w.labels.includes('impl:b'), 'the dependent runs: ' + w.labels.join(' '))
})
