// Scenario 73 of the simulation (run alone with
// node --import tsx --test sim/scenarios/73-lane-from-state.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, world, engine, count, PROFILE } from '../harness.ts'

const launch = { lanes: [{ slug: 'a', issues: [1] }] }
const added = { slug: 'b', issues: [2], labels: ['safety'] }

// One worker; lane b is added to the stored plan ($plan) once a's implementation agent runs.
async function addWhileRunning(s: any) {
  const w = world(6, s)
  const logs: string[] = []
  let granted: any
  const agent = async (prompt: string, opts: any = {}) => {
    if (opts.label === 'impl:a' && s.$plan.lanes.length === 1) s.$plan.lanes.push(added)
    // lw claim offers a claim the worker does not hold again, which the harness's stand-in does not.
    if (opts.label === 'claim' && granted && s.$reoffer && !w.labels.includes('impl:b')) return granted
    const res = await w.agent(prompt, opts)
    if (opts.label === 'claim' && res.lane === 'b') {
      granted = res
      // $adds: fields the claim agent added to the first answer that grants b.
      const adds = s.$adds
      delete s.$adds
      return { ...res, ...adds }
    }
    return res
  }
  const args = { run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: launch, profile: PROFILE, epoch: '1' }
  const rs = await engine()(args, agent, w.parallel, (m: string) => logs.push(m), () => {})
  return { rs, w, logs }
}
const scen = (extra: any = {}) => ({ $plan: structuredClone(launch), a: {}, b: {}, ...extra })

test('73. A lane added to the stored plan while another runs is claimed, its definition read once, and merged in the same epoch.', async () => {
  const s: any = scen()
  const { rs, w } = await addWhileRunning(s)
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']])
  assert.equal(w.labels.filter(l => l.startsWith('lane-def:')).length, 1)
  assert.ok(s.$laneDefPrompts[0].includes('lane-def --run sim --lane b'))
})

test('73b. A definition the agent miscopies (a label lost) is read again, never run as copied.', async () => {
  let tries = 0
  const s: any = scen({ $laneDefTamper: (def: any) => (tries++ ? def : { ...def, labels: [] }) })
  const { rs, w } = await addWhileRunning(s)
  assert.equal(rs.find((r: any) => r.slug === 'b').status, 'merged')
  assert.deepEqual(w.labels.filter(l => l.startsWith('lane-def:')), ['lane-def:b', 'lane-def:b:retry'])
})

test('73c. A definition that is never read starts no lane, and the worker gives up on the claim, not the run.', async () => {
  const s: any = scen({ $laneDefFails: 100, $reoffer: true })
  const { rs, w, logs } = await addWhileRunning(s)
  assert.deepEqual(rs.map((r: any) => r.slug), ['a'])
  assert.equal(count(w, 'impl:b'), 0)
  assert.ok(logs.some(l => l.includes('lane b whose definition was not read')), logs.join('\n'))
})

test('73f. done or stop added to a granted answer whose definition was not read ends nothing: the lane is claimed again.', async () => {
  for (const $adds of [{ done: true }, { stop: true }]) {
    const { rs } = await addWhileRunning(scen({ $laneDefFails: 2, $reoffer: true, $adds }))
    assert.deepEqual(rs.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']], JSON.stringify($adds))
  }
})

const profile = { gates: ['ci', { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
const merger = (s: any) => run({ run: 'sim', role: 'merger', workers: ['w1'], plan: launch, profile }, s)

test('73d. The merger reads an added lane before merging it: its owner-approval gate applies, and it is not merged.', async () => {
  const s: any = {
    $plan: { lanes: [...launch.lanes, added] },
    $take: [[{ id: 'm1', type: 'merge', from: 'b/review' }]],
    $mergeResult: (prompt: string) => ({ status: prompt.includes('merge_method=squash') ? 'merged' : 'awaiting_owner', answered: true, notes: '' }),
  }
  const { res } = await merger(s)
  const [gate] = s.$mergePrompts
  assert.ok(gate.includes('--gates ci,closing-refs --broker') && !gate.includes('merge_method=squash'), 'a gate check only')
  assert.deepEqual(res.handled, ['b: awaiting_owner'])
})

test('73e. A lane the merger cannot read gets a retry answer and no merge agent.', async () => {
  for (const s of [
    { $plan: { lanes: [...launch.lanes, added] }, $laneDefFails: 2 },
    { $plan: { lanes: [...launch.lanes, added] }, $laneDefTamper: (def: any) => ({ ...def, labels: [] }) },
  ] as any[]) {
    s.$take = [[{ id: 'm1', type: 'merge', from: 'b/review' }]]
    const { res, w } = await merger(s)
    assert.equal(count(w, 'merge:'), 0)
    assert.deepEqual(res.handled, ['b: retry'])
    assert.ok(s.$delivered[0].includes('"status":"retry"'))
  }
})
