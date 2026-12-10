// Scenario 51 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/51-finish-refused.test.ts).
// A worker's finish agent that refuses its commands (#123) returns lines [] and runs nothing: the
// worker must not count it done. The engine runs the step once more with a fresh agent, then fails
// the worker loudly; either way the lane's implementation agent gets its final and the run ends.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, count, within } from '../harness.ts'

const args = (plan: any) => ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, brief: false, epoch: '2' })
const plan = { lanes: [{ slug: 'a', issues: [1] }] }

async function go(scen: any) {
  const w = world(2, scen)
  const logs: string[] = []
  const settled = await within(
    engine()(args(plan), w.agent, w.parallel, (m: string) => { logs.push(m) }, () => {}).then((r: any) => ({ r }), (error: any) => ({ error })),
    () => 'deadlock or hang: ' + w.labels.slice(-8).join(' > '))
  return { w, logs, ...settled } as { w: any, logs: string[], r?: any, error?: any }
}

test('51a. The finish agent refuses once: the step runs again with a fresh agent, the worker ends normally.', async () => {
  const scen: any = { $plan: plan, $finishRefuses: 1 }
  const { w, r, error, logs } = await go(scen)
  assert.equal(error, undefined)
  assert.deepEqual(r.map((x: any) => [x.slug, x.status]), [['a', 'merged']])
  assert.equal(scen.$finishPrompts.length, 2, 'the refused step and its retry')
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('finish')), ['finish', 'finish:retry'])
  assert.deepEqual(scen.$coord.filter((c: string) => c.startsWith('finish')), ['finish w1'], 'finish-track ran once, by the second agent')
  assert.ok(logs.some((l) => /did not return the finish-track output/.test(l)), logs.join('\n'))
})

test('51b. The finish agent refuses twice: the worker fails loudly, finish-track never ran, and the run still ends.', async () => {
  const scen: any = { $plan: plan, $finishRefuses: 2 }
  const { w, r, error } = await go(scen)
  assert.equal(r, undefined, 'the worker did not return as if it had finished')
  assert.match(String(error && error.message), /worker w1: the finish agent twice returned without the output of finish-track/)
  assert.equal(scen.$finishPrompts.length, 2, 'one retry, not more')
  assert.equal((scen.$coord || []).filter((c: string) => c.startsWith('finish')).length, 0)
  assert.equal(count(w, 'impl:a'), 1, 'the lane ran and its implementation agent ended')
})
