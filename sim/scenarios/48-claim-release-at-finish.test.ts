// Scenario 48 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/48-claim-release-at-finish.test.ts).
// A worker that ends while it still holds a claim (#104) releases it, so the other worker takes the
// lane in the same epoch, without a relaunch; the #70 guard stays (a lane starts only on its own grant).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, count, within } from '../harness.ts'

const args = (plan: any, worker: string) => ({ run: 'sim', role: 'worker', worker, workers: ['w1', 'w2'], plan, profile: PROFILE, brief: false, epoch: '2' })

async function go(scen: any) {
  const w = world(2, scen)
  const logs: string[] = []
  const fn = engine()
  const run = (worker: string) => fn(args(scen.$plan, worker), w.agent, w.parallel, (m: string) => { logs.push(`${worker}: ${m}`) }, () => {})
  const rs = await within(Promise.all([run('w1'), run('w2')]), () => 'deadlock or hang: ' + w.labels.slice(-8).join(' > '))
  return { w, rs, logs }
}

test('48a. w1 claims a lane, the answer reaches its Workflow as done (the lane never starts), w1 ends: its finish agent releases the lane and w2 runs it, no relaunch.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  let lost = false
  const scen: any = {
    $plan: plan,
    // lw claim ran for w1 and claimed a; the claim agent answers {done: true} instead of the lane.
    $claimTamper: async (_n: number, prompt: string, fake: () => Promise<any>) => {
      if (lost || !/ --worker w1 /.test(prompt)) return fake()
      lost = true
      await fake()
      return { done: true, skipped: [] }
    },
  }
  const { w, rs, logs } = await go(scen)
  assert.ok(lost)
  const [r1, r2] = rs
  assert.deepEqual(r1, [], 'w1 started nothing')
  assert.deepEqual(r2.map((r: any) => [r.slug, r.status]), [['a', 'merged']], 'w2 ran the lane')
  assert.equal(count(w, 'impl:a'), 1)
  assert.ok(scen.$coord.indexOf('release w1') < scen.$coord.indexOf('finish w1'), 'w1 released before it finished: ' + scen.$coord.join(', '))
  assert.ok(logs.some(l => /^w1: .*finishing|^w1: /.test(l)))
})

test('48b. A worker that ends releases after it recorded its lanes: the finish agent runs --record-only, then release-worker, then finish-track.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
  const scen: any = { $plan: plan }
  const { w, rs } = await go(scen)
  assert.deepEqual(rs.flat().map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']])
  for (const p of scen.$finishPrompts) {
    const at = (s: string) => p.indexOf(s)
    assert.ok(at(' release-worker ') > 0 && at(' release-worker ') < at(' finish-track '), 'release, then finish: ' + p)
    if (p.includes('--record-only')) assert.ok(at('--record-only') < at(' release-worker '), 'the lanes are recorded done before the release: ' + p)
  }
  assert.equal(count(w, 'impl:a'), 1)
  assert.equal(count(w, 'impl:b'), 1)
})
