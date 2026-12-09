// Scenario 41 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/41-reviewer-brief-path.test.ts).
// The review agent is pointed at the lane brief (a path, not the content) only when the brief is on
// and the lane has one.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LANE_BRIEF } from '../../src/shared/protocol.ts'
import { run, lane } from '../harness.ts'

test('41. The reviewer prompt names <lane dir>/brief.md only when the brief is on and the lane has a brief.', async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const on = await run({ run: 'sim', track: 'A', plan: one }, {})
  const p = on.w.rev.a.prompts[0]
  assert.ok(/The lane brief is in \S+\/lanes\/a\/brief\.md/.test(p), 'a fresh lane with a brief points the reviewer at the file')
  assert.ok(!p.includes(LANE_BRIEF), 'the path only, never the content')
  const off = await run({ run: 'sim', track: 'A', plan: one, brief: false }, {})
  assert.ok(!off.w.rev.a.prompts[0].includes('brief.md'), 'brief: false leaves the reviewer prompt without the brief')
  const resumed = await run({ run: 'sim', track: 'A', plan: one }, { $status: ['a|active|fix|100|1'] })
  assert.ok(/The lane brief is in \S+\/lanes\/a\/brief\.md/.test(resumed.w.rev.a.prompts[0]), 'a run restart still points at the saved brief')
})
