// Scenario 19 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/19-pr-only.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("19. pr-only: the merge agent gates the PR and never merges; the lane ends ready.", async () => {
  const one = { tracks: ['A'], integrate: 'pr-only', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { a: { merges: ['ready'] } })
  assert.equal(res[0].status, 'ready')
  assert.ok(w.rev.a.prompts[0].includes('ready (this run leaves PRs open)'))
  const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, mscen)
  const mp = mscen.$mergePrompts[0]
  assert.ok(mp.includes('never merge') && mp.includes('and answer ready with head = the head that passed the gates') && !mp.includes('merge_method=squash'))
})
