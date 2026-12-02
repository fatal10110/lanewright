// Scenario 35 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/35-overlap-hold.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE } from '../harness.ts'

const args = (plan: any, epoch: string, retry?: string[]) =>
  ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch, ...(retry ? { retry } : {}) })

test('35a. An unmerged lane with a PR holds its touches: an overlapping lane waits for a later epoch, then runs after it merges.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1], touches: ['src/x'] }, { slug: 'b', issues: [2], touches: ['src/x/y.ts'] }] }
  // Epoch 1: a ends merge_blocked with its PR open; b overlaps a's touches and has no dep on a.
  const s1: any = { $plan: plan, a: { merges: ['merge_blocked'] } }
  const w1 = world(2, s1)
  const logs: string[] = []
  const rs1 = await engine()(args(plan, '1'), w1.agent, w1.parallel, (m: string) => { logs.push(m) }, () => {})
  assert.deepEqual(rs1.map((r: any) => [r.slug, r.status]), [['a', 'merge_blocked']])
  assert.ok(!w1.labels.includes('impl:b'), 'b is not claimed while a holds its touches: ' + w1.labels.join(' '))
  assert.equal(w1.state.b, undefined, 'b stays pending (never skipped)')
  assert.ok(logs.some(m => /waiting for an overlapping lane to land: b waits on a/.test(m)), 'the worker reports what b waits on: ' + logs.join(' | '))
  // Epoch 2, a retried: a merges first, then b runs.
  const s2: any = { $plan: plan, $retry: ['a'], a: {}, b: {} }
  const w2 = world(2, s2)
  Object.assign(w2.state, JSON.parse(JSON.stringify(w1.state)))
  const rs2 = await engine()(args(plan, '2', ['a']), w2.agent, w2.parallel, () => {}, () => {})
  assert.deepEqual(rs2.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']])
  assert.equal(s2.b.saw.a, 'merged', 'b started only after a merged')
})

test('35b. A running lane that changed a path outside its touches (lw touched) holds it: a lane declaring that path waits.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1], touches: ['src/a'] }, { slug: 'b', issues: [2], touches: ['docs/guide.md'] }] }
  const s: any = { $plan: plan, a: {}, b: {} }
  const w = world(2, s)
  // What lw touched recorded for a: a path it does not declare.
  w.state.a = { touched: ['src/a/main.ts', 'docs/guide.md'] }
  const rs = await engine()(args(plan, '1'), w.agent, w.parallel, () => {}, () => {})
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']])
  assert.equal(s.b.saw.a, 'merged', 'b waited for a, which changed docs/guide.md')
  assert.ok(s.a.prompts[0].includes(' touched --run sim --lane a --head <sha>'), 'the implementation prompt records the changed paths after each push')
})

test('35c. A lane whose dep waits on an overlap waits with it: the epoch ends instead of hanging, and both run once the holder merged.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1], touches: ['src/x'] }, { slug: 'b', issues: [2], touches: ['src/x'] }, { slug: 'c', issues: [3], deps: ['b'] }] }
  const s1: any = { $plan: plan, a: { merges: ['merge_blocked'] } }
  const w1 = world(2, s1)
  const logs: string[] = []
  const rs1 = await engine()(args(plan, '1'), w1.agent, w1.parallel, (m: string) => { logs.push(m) }, () => {})
  assert.deepEqual(rs1.map((r: any) => [r.slug, r.status]), [['a', 'merge_blocked']])
  assert.equal(w1.state.b, undefined, 'b stays pending')
  assert.equal(w1.state.c, undefined, 'c stays pending')
  assert.ok(logs.some(m => /b waits on a; c waits on b \(dep\)/.test(m)), 'the worker reports the chain: ' + logs.join(' | '))
  const s2: any = { $plan: plan, $retry: ['a'], a: {}, b: {}, c: {} }
  const w2 = world(2, s2)
  Object.assign(w2.state, JSON.parse(JSON.stringify(w1.state)))
  const rs2 = await engine()(args(plan, '2', ['a']), w2.agent, w2.parallel, () => {}, () => {})
  assert.deepEqual(rs2.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged'], ['c', 'merged']])
  assert.equal(s2.b.saw.a, 'merged', 'b started only after a merged')
})
