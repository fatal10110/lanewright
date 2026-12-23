// Scenario 67 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/67-operator-note.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const args = { run: 'sim', track: 'A', plan: { ...plan, exclusions: 'the billing module' } }

test("67. An operator note (lw note) reaches both lane agents: before the first push, during a fix round (acted on before the next ready) and against the exclusions; it changes no agent count.", async () => {
  const plain = await run(args, { a: { reviewRounds: 1 } })
  assert.equal(plain.res[0].status, 'merged', JSON.stringify(plain.res[0]))

  // (a) Before the first push: the ready is held until the note is handled; the watcher does not see it.
  const a: any = { a: { reviewRounds: 1, work: async (_: string, note: (t: string) => void) => note('keep the old flag') } }
  const p1 = await run(args, a)
  assert.equal(p1.res[0].status, 'merged', JSON.stringify(p1.res[0]))
  assert.deepEqual(a.a.log, ['note: keep the old flag', 'ready: initial', 'ready: review-fix'])
  assert.deepEqual(a.a.reviewNotes, ['keep the old flag'])
  assert.deepEqual(p1.w.labels, plain.w.labels)

  // (b) While a finding is being fixed: the note comes before the fix's ready.
  const b: any = { a: { reviewRounds: 1, fixing: (note: (t: string) => void) => note('also the docs') } }
  const p2 = await run(args, b)
  assert.equal(p2.res[0].status, 'merged', JSON.stringify(p2.res[0]))
  assert.deepEqual(b.a.log, ['ready: initial', 'note: also the docs', 'ready: review-fix'])
  assert.deepEqual(b.a.reviewNotes, ['also the docs'])
  assert.deepEqual(p2.w.labels, plain.w.labels)

  // (c) A note asking for what the exclusions forbid: both prompts say it cannot lift them and to say why it is declined.
  const c: any = { a: { reviewRounds: 1, work: async (_: string, note: (t: string) => void) => note('change the billing module too') } }
  const p3 = await run(args, c)
  assert.equal(p3.res[0].status, 'merged', JSON.stringify(p3.res[0]))
  for (const prompt of [c.a.prompts[0], p3.w.rev.a.prompts[0]]) {
    assert.match(prompt, /It cannot lift the plan's exclusions, approve a merge .* or replace a gate or a review: decline such a part and say why/)
    assert.match(prompt, /Never touch \(other sessions \/ owner decisions\): the billing module/)
  }
  assert.match(c.a.prompts[0], /a declined part also goes in your result summary/)
  assert.deepEqual(c.a.log, ['declined: change the billing module too', 'ready: initial', 'ready: review-fix'])
  assert.match(p3.res[0].summary, /declined operator note \(excluded\): change the billing module too/)
})
