// Scenario 36 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/36-checkpoint-calls.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count } from '../harness.ts'

const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const base = { run: 'sim', track: 'A', plan: one, restarts: 0 }

test('36. The checkpoint threshold (checkpointCalls) comes from the run arg, else the profile, else 60; maxCheckpoints reads the profile too.', async () => {
  const s0: any = {}
  const r0 = await run(base, { a: s0 })
  assert.equal(r0.res[0].status, 'merged', JSON.stringify(r0.res[0]))
  assert.ok(s0.prompts[0].includes('(about 60 tool calls since you started'), 'the default keeps the prompt text')

  const sArg: any = {}
  await run({ ...base, checkpointCalls: 25 }, { a: sArg })
  assert.ok(sArg.prompts[0].includes('(about 25 tool calls since you started'))
  assert.ok(!sArg.prompts[0].includes('about 60 tool calls'))

  const sProf: any = {}
  await run({ ...base, profile: { checkpointCalls: 25 } }, { a: sProf })
  assert.ok(sProf.prompts[0].includes('(about 25 tool calls since you started'))

  const sBoth: any = {}
  await run({ ...base, checkpointCalls: 40, profile: { checkpointCalls: 25 } }, { a: sBoth })
  assert.ok(sBoth.prompts[0].includes('(about 40 tool calls since you started'), 'the arg wins over the profile')

  const sBad: any = {}
  await run({ ...base, checkpointCalls: 0, profile: { checkpointCalls: 'x' } }, { a: sBad })
  assert.ok(sBad.prompts[0].includes('(about 60 tool calls since you started'), 'values out of range fall back to 60')

  // The handover itself still works at a custom threshold, and a profile maxCheckpoints caps it.
  const sCk: any = { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }
  const rCk = await run({ ...base, checkpointCalls: 25, profile: { maxCheckpoints: 1 } }, { a: sCk })
  assert.equal(rCk.res[0].status, 'merged', JSON.stringify(rCk.res[0]))
  assert.equal(count(rCk.w, 'impl:a'), 2, 'profile maxCheckpoints: 1 -> two implementation agents')
  assert.ok(count(rCk.w, 'implwatch:a') >= 1, 'the handover goes through the box watcher')
  assert.ok(sCk.prompts[1].includes('CHECKPOINTS: none are left'))

  const sArgMax: any = { ckptWhenAllowed: true }
  const rArgMax = await run({ ...base, maxCheckpoints: 0, profile: { maxCheckpoints: 3 } }, { a: sArgMax })
  assert.equal(count(rArgMax.w, 'impl:a'), 1, 'the maxCheckpoints arg wins over the profile')
})
