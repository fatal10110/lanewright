// Scenario 31 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/31-preflight-slim-types.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, world, engine, PROFILE, lane } from '../harness.ts'

test("31. Preflight: a workflow checks every slim type it uses before any work. One missing type stops the whole run (lw stop) with a message naming what it tried; no lane starts, no broker dies while lanes wait on it.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const sc: any = { $missing: ['lanewright:lw-impl', 'lw-impl'] }
  const w = world(2, sc)
  await assert.rejects(engine()({ run: 'sim', track: 'A', plan: one, profile: PROFILE }, w.agent, w.parallel, () => {}, () => {}),
    /no agent type for the impl role is installed in this session \(tried lanewright:lw-impl, lw-impl\)/)
  assert.ok(sc.$runStopped, 'the run is stopped so the other workflows wind down')
  assert.ok(!w.labels.some(l => /^(brief|impl|review|watch):/.test(l)), 'no lane starts: ' + w.labels.join(' '))
  // A project type the profile names is the one the message points at.
  const sc2 = { $missing: ['my-review'] }
  const w2 = world(2, sc2)
  await assert.rejects(engine()({ run: 'sim', track: 'A', plan: one, profile: Object.assign({}, PROFILE, { agentTypes: { review: 'my-review' } }) }, w2.agent, w2.parallel, () => {}, () => {}),
    /tried my-review\)\. Install that project agent/)
  // The merger checks merge and deliver before it takes a request.
  const ms: any = { $missing: ['lanewright:lw-merge', 'lw-merge'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await assert.rejects(run({ run: 'sim', role: 'merger', plan: one }, ms), /merge role/)
  assert.ok(ms.$runStopped && !(ms.$mergePrompts || []).length)
  // Without coord nothing can run the stop: the workflow just fails at once.
  const cs: any = { $missingTypes: true }
  await assert.rejects(run({ run: 'sim', track: 'A', plan: one }, cs), /coord role/)
  assert.ok(!cs.$runStopped)
})
