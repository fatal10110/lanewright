// Scenario 17 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/17-helper-routing.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("17. Helper routing: agentType helpers run as that type, role helpers as lw-<role>, perLane counts per type.", async () => {
  const profile = { helpers: {
    'java-lookup': { describe: 'x', agentType: 'java-lookup', model: 'cheap' },
    researcher: { describe: 'y', perLane: 1 },
    runner: { describe: 'z', role: 'runner' } } }
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile }, {
    $take: [[{ id: 'h1', type: 'java-lookup', from: 'a/impl' }, { id: 'h2', type: 'runner', from: 'a/impl' }, { id: 'h3', type: 'researcher', from: 'a/impl' }, { id: 'h4', type: 'researcher', from: 'b/impl' }, { id: 'h5', type: 'researcher', from: 'a/review' }]],
  })
  assert.equal(res.served.length, 4, 'a second researcher request from lane a is denied')
  const t = Object.fromEntries(w.types.map(([l, ty]) => [l, ty]))
  assert.equal(t['java-lookup:a/impl'], 'java-lookup')
  assert.equal(t['runner:a/impl'], 'lanewright:lw-runner')
  assert.equal(t['researcher:a/impl'], 'lanewright:lw-scout', 'a helper with no type or role runs read-only, never on the default subagent')
  assert.equal(w.models.find(([l]) => l === 'java-lookup:a/impl')![1], 'cheap')
})
