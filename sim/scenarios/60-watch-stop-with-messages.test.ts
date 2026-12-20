// Scenario 60 of the simulation (run alone with
// node --import tsx --test sim/scenarios/60-watch-stop-with-messages.test.ts).
// A watch answer carrying messages and stop: true (lw recv never prints both) does not stop the
// worker (#150): the messages are handled and the lane finishes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, count, within } from '../harness.ts'

const tamper = (r: any) => (r.messages.length ? { ...r, stop: true } : r)
const two = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] }
async function go(scen: any) {
  const w = world(2, { $plan: two, ...scen })
  const rs = await within(engine()({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: two, profile: PROFILE, epoch: '2' },
    w.agent, w.parallel, () => {}, () => {}), () => 'hang: ' + w.labels.slice(-6).join(' > '))
  return { w, rs }
}
const merged = (rs: any) => assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['a', 'merged'], ['b', 'merged']])

test('60a. A review-box watch answer with messages and stop: true, and no STOP file, does not stop the worker (lifecycle watch site).', async () => {
  const { w, rs } = await go({ $watchTamper: async (_p: string, real: () => Promise<any>) => tamper(await real()) })
  merged(rs)
  assert.equal(count(w, 'impl:b'), 1, 'the next lane is claimed and run')
})

test('60b. The late watch after a checkpoint past the first push ignores stop: true that rides on messages.', async () => {
  const { w, rs } = await go({
    a: { ckptWhenAllowed: true, ckptFast: true, reviewRounds: 0, reviewDelay: 10 },
    $watchTamper: async (_p: string, real: () => Promise<any>) => tamper(await real()),
  })
  merged(rs)
  assert.equal(count(w, 'impl:b'), 1)
})

test('60c. An implementation-box watch answer with a final message and stop: true does not stop the worker.', async () => {
  const { w, rs } = await go({
    a: { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 },
    $implWatchTamper: tamper,
  })
  assert.ok(count(w, 'implwatch:a') >= 1, 'the box watcher ran')
  merged(rs)
  assert.equal(count(w, 'impl:b'), 1)
})
