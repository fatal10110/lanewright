// Scenario 32 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/32-agent-failure-mid-run.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("32. An agent that fails mid-run never strands its lane or kills a broker: a crashed implementation agent is replaced, a crashed merge agent gets the lane a retry answer.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { $throwOnce: ['impl:a'] })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  const ms: any = { $throwOnce: ['merge:a'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm2', type: 'merge', from: 'a/review' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan: one }, ms)
  assert.equal(m.res.handled.length, 2, 'the broker served on after the crash')
  assert.ok(ms.$delivered.some((d: any) => d.includes('"status":"retry"') && d.includes('merge agent failed')))
  // Polls per coordination agent stay under lw-coord's turn cap whatever the run args say.
  const bs: any = {}
  await run({ run: 'sim', track: 'A', plan: one, brief: false, waitCalls: 500, takeCalls: 500 }, bs)
  assert.ok(bs.$watchPrompts[0].includes('at most 30 recv runs'), 'waitCalls is capped at 30')
  const ts = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one, takeCalls: 500 }, ts)
})
