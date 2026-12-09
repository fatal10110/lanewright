// Scenario 40 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/40-agent-limit.test.ts).
// The Workflow tool allows 1000 agents per run; the simulation scales the limit down (args.agentLimit).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

const plan = { tracks: ['A'], waves: [] }
const idle = () => ({ $reply: { events: [], timeout: true, stop: false } })
const idles = (n: number) => Array.from({ length: n }, idle)

test('40a. A merger at 90% of the agent limit takes no new request, leaves the marker once and returns: no stop of the run, no failing calls.', async () => {
  const scen: any = { $take: idles(100) }
  const { res, w } = await run({ run: 'sim', role: 'merger', plan, agentLimit: 20 }, scen)
  assert.equal(res.limit, true)
  assert.equal(w.labels.length - 1, 18, '90% of 20 agents (the start-up probes and the takes), then the marker')
  assert.equal(w.labels.filter(l => l === 'retire').length, 1, 'one marker agent')
  assert.ok(!w.labels.includes('stop') && !scen.$runStopped, 'the run itself is not stopped')
  assert.match(scen.$retired[0], / retire --run sim --broker merge --reason '[^']*reached the agent limit[^']*relaunch it with the same epoch'/)
})

test('40b. The merge loop and the helper broker the merger starts share one count.', async () => {
  const scen: any = {
    $take: [{ $reply: { events: [], timeout: false, stop: false, helpers: true } }, ...idles(100)],
    $helperTake: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }], ...idles(100)],
  }
  const { res, w } = await run({ run: 'sim', role: 'merger', plan, agentLimit: 20 }, scen)
  assert.equal(res.limit, true)
  assert.deepEqual(res.served, ['lookup a/impl'])
  assert.equal(w.labels.length - 1, 18, 'merge takes, helper takes, the helper and deliver agents: 18 in all, then the marker')
  assert.ok(w.labels.includes('take') && w.labels.includes('deliver:h1'))
  assert.equal(w.labels.filter(l => l === 'retire').length, 1, 'the merger writes the one marker')
  assert.ok(scen.$retired[0].includes('--broker merge'))
})

test('40c. A standalone helper broker leaves its own marker.', async () => {
  const scen: any = { $take: idles(100) }
  const { res, w } = await run({ run: 'sim', role: 'helper', plan, agentLimit: 20 }, scen)
  assert.equal(res.limit, true)
  assert.equal(w.labels.length - 1, 18)
  assert.ok(scen.$retired[0].includes('--broker helper'))
})

test('40d. Failing agent calls count: a run whose every agent fails ends at the limit with the marker attempted, not after thousands of tries.', async () => {
  const scen: any = { $takeFails: 1000, $stopFails: 1000, $take: [] }
  const { res, w } = await run({ run: 'sim', role: 'merger', plan, agentLimit: 100 }, scen)
  assert.equal(res.limit, true)
  assert.ok(w.labels.length <= 100, `${w.labels.length} agent calls`)
})

test('40e. Without the arg the limit is the Workflow tool\'s 1000: a quiet merger polls on, never reaching a scaled-down cutoff.', async () => {
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, { $take: idles(30) })
  assert.equal(res.limit, undefined)
  assert.ok(!w.labels.includes('retire'))
})
