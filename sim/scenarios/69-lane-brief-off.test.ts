// Scenario 69 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/69-lane-brief-off.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by, count } from '../harness.ts'

const POINTER = /The lane brief is in \S+\/brief\.md/

test("69. A lane with brief: false has no brief agent, and its prompts read as with the run arg off; the run arg off covers every lane (#157).", async () => {
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A', { brief: false })] }] }
  const go = async (args: any, scen: any = {}) => {
    const sc: any = { a: {}, b: {}, ...scen }
    const { res, w } = await run({ run: 'sim', track: 'A', plan, ...args }, sc)
    return { res, w, sc }
  }

  const on = await go({})
  for (const s of ['a', 'b']) assert.equal(by(on.res)[s].status, 'merged', JSON.stringify(by(on.res)[s]))
  assert.equal(count(on.w, 'brief:a'), 1)
  assert.equal(count(on.w, 'brief:b'), 0)
  assert.match(on.w.rev.a.prompts[0], POINTER)
  assert.doesNotMatch(on.w.rev.b.prompts[0], POINTER)

  const off = await go({ brief: false })
  assert.equal(off.w.labels.filter(l => l.startsWith('brief:')).length, 0)
  assert.equal(on.sc.b.prompts[0], off.sc.b.prompts[0])
  assert.equal(on.w.rev.b.prompts[0], off.w.rev.b.prompts[0])
  assert.notEqual(on.sc.a.prompts[0], off.sc.a.prompts[0])

  // A resumed lane: its review agent is pointed at no brief either.
  const resumed = await go({}, { $status: ['b|active|fix|100|1'] })
  assert.equal(count(resumed.w, 'brief:b'), 0)
  assert.doesNotMatch(resumed.w.rev.b.prompts[0], POINTER)
})
