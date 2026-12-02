// Scenario 26 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/26-helper-type-missing.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("26. A helper whose agent type is missing never runs on the default subagent: the lane gets an error answer and does the lookup itself.", async () => {
  const profile = { helpers: { lookup: { describe: 'x', agentType: 'java-lookup' } } }
  const scen: any = { $missing: ['java-lookup'], $take: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }]] }
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile }, scen)
  assert.equal(res.served.length, 1)
  assert.ok(w.refused.includes('java-lookup'))
  assert.ok(!w.types.some(([l, ty]) => l === 'lookup:a/impl' && ty === null), 'no default-subagent rerun')
  assert.ok(scen.$delivered.some((d: any) => d.includes('ERROR: the lookup helper') && d.includes('not installed')), 'the lane is told')
})
