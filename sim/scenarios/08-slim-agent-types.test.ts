// Scenario 8 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/08-slim-agent-types.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan, lane } from '../harness.ts'

test("8. Slim agent types: each role runs as its plugin type (lanewright:lw-*); a type missing from the session's registry is refused once per candidate, and then the workflow stops: it never runs a role on the default subagent (every tool) unless the profile opts in with agentTypes.<role> = [].", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { reviewRounds: 1 } })
  assert.equal(res[0].status, 'merged')
  const t = Object.fromEntries(w.types.map(([l, ty]) => [l.split(':')[0], ty]))
  assert.equal(t.impl, 'lanewright:lw-impl')
  assert.equal(t.review, 'lanewright:lw-review')
  assert.equal(t.watch, 'lanewright:lw-coord')
  const m = await run({ run: 'sim', role: 'merger', plan }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.deepEqual(m.w.types.filter(([l]) => l.startsWith('probe:')).map(([l, ty]) => l + '=' + ty),
    ['probe:coord=lanewright:lw-coord', 'probe:merge=lanewright:lw-merge', 'probe:deliver=lanewright:lw-deliver', 'probe:brief=lanewright:lw-brief',
      'probe:impl=lanewright:lw-impl', 'probe:review=lanewright:lw-review', 'probe:scout=lanewright:lw-scout', 'probe:runner=lanewright:lw-runner'],
    'the workflow that probes checks every type the run uses first, not only its own')
  assert.deepEqual(m.w.types.filter(([l]) => !l.startsWith('probe:')).map(([l, ty]) => ty), ['lanewright:lw-coord', 'lanewright:lw-merge', 'lanewright:lw-coord', 'lanewright:lw-coord'])

  await assert.rejects(run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] } }, {
    $missingTypes: true, $take: [[{ id: 'x1', type: 'runner', from: 'a/impl' }]],
  }), /no agent type for the coord role is installed.*lw agents --install/, 'a missing slim type stops the workflow')
  const optin = { agentTypes: { coord: [], deliver: [], runner: [] }, helpers: { runner: { describe: 'z', role: 'runner' } } }
  const miss = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile: optin }, {
    $missingTypes: true,
    $take: [[{ id: 'x1', type: 'runner', from: 'a/impl' }], [{ id: 'x2', type: 'runner', from: 'a/impl' }]],
  })
  assert.equal(miss.res.served.length, 2)
  assert.deepEqual(miss.w.refused, [], 'an opted-in role does not even ask for its slim type')
  assert.ok(miss.w.types.every(([, ty]) => ty === null), 'opted-in roles run on the default subagent')
  const bare = await run({ run: 'sim', role: 'merger', plan, profile: { models: {} } }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.ok(bare.w.labels.length > 2)
  assert.deepEqual(bare.w.nullOpts, [], 'a model the profile leaves unset is not passed as null: the agent type\'s own model applies')
})
