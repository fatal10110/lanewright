// Scenario 58 of the simulation: the read cap (profile readCap) reaches the agents' task text.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const base = { run: 'sim', track: 'A', plan: one, restarts: 0 }

test('58. The read cap (readCap) comes from the profile, else 200, and no prompt keeps the old 80-line rule.', async () => {
  const s0: any = {}
  const r0 = await run(base, { a: s0 })
  assert.equal(r0.res[0].status, 'merged', JSON.stringify(r0.res[0]))
  assert.ok(s0.prompts[0].includes('up to 200 lines'), 'the default cap is in the task')
  assert.ok(s0.prompts[0].includes('never page through a file one slice per turn'))
  assert.ok(!s0.prompts[0].includes('at most 80 lines'))

  const sProf: any = {}
  await run({ ...base, profile: { readCap: 120 } }, { a: sProf })
  assert.ok(sProf.prompts[0].includes('up to 120 lines'))
  assert.ok(!sProf.prompts[0].includes('up to 200 lines'))

  const sBad: any = {}
  await run({ ...base, profile: { readCap: 0 } }, { a: sBad })
  assert.ok(sBad.prompts[0].includes('up to 200 lines'), 'a bad value falls back')
})
