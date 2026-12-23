// Scenario 62 of the simulation (run alone with
// node --import tsx --test sim/scenarios/62-head-check-unknown.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan } from '../harness.ts'

test("62. Merger: a head-check that answers unknown is run again, and the lane merges without another review round.", async () => {
  const answers: any[] = [{ ok: false, unknown: 'head', reason: 'commit not found: the head' }, { ok: true, branch_update: true }]
  const seen: any[] = []
  const scen: any = {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review', question: '{"pr":7,"head":"abc1234"}' }]],
    // A merge agent doing what step 1 of its prompt says with each head-check result.
    $mergeResult: (prompt: string) => {
      assert.match(prompt, / head-check --run sim --lane a --approved <requested head> --pr <pr> :/)
      const rerun = /"unknown" [^.]* never head_moved: run pr-state and head-check again/.test(prompt)
      let r = answers.shift()
      seen.push(r)
      while (r.unknown && rerun && answers.length) seen.push(r = answers.shift())
      return { status: r.ok ? 'merged' : 'head_moved', answered: false, notes: r.reason || '' }
    },
  }
  await run({ run: 'sim', role: 'merger', plan }, scen)
  assert.equal(seen.length, 2)
  const d = scen.$delivered.join('\n')
  assert.doesNotMatch(d, /head_moved/)
})
