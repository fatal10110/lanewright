// Scenario 24 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/24-retry-unresolved-drains-final.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, world, engine, PROFILE, lane } from '../harness.ts'

test("24. Retrying an unresolved lane: the stale final of the earlier run is drained before any agent starts, and the lane resumes at stage fix with a fresh round budget.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('u', 'A')] }] }
  const r1 = await run({ run: 'sim', track: 'A', plan: one, maxRounds: 2, brief: false }, { u: { reviewRounds: 9 } })
  assert.equal(r1.res[0].status, 'unresolved')
  assert.ok(r1.w.rev.u.prompts[0].includes('--set status=unresolved --set stage=fix'), 'the round limit leaves a stage a retry can act on')
  const sc: any = { u: { reviewRounds: 1 }, $status: ['u|unresolved|fix|100|2'] }
  const w = world(2, sc)
  w.preload('u', 'impl', 'final')
  w.preload('u', 'impl', 'final')
  const res = await engine()({ run: 'sim', track: 'A', plan: one, retry: ['u'], profile: PROFILE }, w.agent, w.parallel, () => {}, () => {})
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.ok(w.labels.indexOf('drain:u') >= 0 && w.labels.indexOf('drain:u') < w.labels.indexOf('impl:u'), 'drained before the agents start')
  assert.ok(sc.$drainPrompts[0].includes('--box impl --kinds final --history'), 'finals already read are retired too, so send --once does not skip the next one')
})
