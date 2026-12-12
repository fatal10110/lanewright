// Scenario 55 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/55-pr-only-merged-or-closed.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

test('55. pr-only: a lane whose PR someone merged during the run ends merged; one whose PR was closed ends merge_blocked, and its review agent is told to keep the reason in the notes.', async () => {
  const lanes = [{ slug: 'landed', track: 'A', issues: [1] }, { slug: 'shut', track: 'A', issues: [2] }]
  const plan = { tracks: ['A'], integrate: 'pr-only', waves: [{ name: '1', lanes }] }
  const sc: any = { landed: { merges: ['merged'] }, shut: { merges: ['merge_blocked'] } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, brief: false }, sc)
  const r = by(res)
  assert.equal(r.landed.status, 'merged', 'a pr-only lane merged outside the run ends merged')
  assert.equal(r.shut.status, 'merge_blocked')
  const rp = w.rev.shut.prompts[0]
  assert.ok(rp.includes('"status":"ready|merged|'), 'merged is an answer a pr-only review agent expects')
  assert.ok(rp.includes("- merge_blocked (a refused merge, or a PR closed without merging: the notes say which): send final {\"reason\":\"merge_blocked\"} --set status=merge_blocked --set 'notes=<notes of the answer, without quotes, backticks or $>';"),
    'the review prompt tells the agent to keep why the merge was blocked (the fake agent writes no notes)')
})
