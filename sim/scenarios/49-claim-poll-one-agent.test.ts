// Scenario 49 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/49-claim-poll-one-agent.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

// What lw claim does with --wait: poll (each fake claim waits a few ticks when nothing is claimable)
// up to the "at most N runs" of the prompt, and return the first answer that is not "wait".
const longPoll = (scen: any) => {
  scen.$polls = []
  scen.$claimTamper = async (_n: number, prompt: string, fake: () => Promise<any>) => {
    const calls = Number(prompt.match(/at most (\d+) runs in total/)![1])
    let r: any
    let i = 0
    for (; i < calls; i++) {
      r = await fake()
      if (!r.wait) break
    }
    scen.$polls.push(i + 1)
    return r
  }
}

test('49. A worker with a free slot while its lane runs and nothing claimable keeps one claim agent polling for the whole WAIT_CALLS x WAIT_SECS, not one agent per wait; a lane that ends meanwhile still gets its final and --done at once.', async () => {
  // b shares a hot group with a: it is claimable only once a has ended. a runs for a long time.
  const plan = { lanes: [{ slug: 'a', issues: [1], hot: ['g'] }, { slug: 'b', issues: [2], hot: ['g'] }] }
  const scen: any = { $plan: plan, a: { slowWatches: 1, reviewDelay: 6, reviewNoFinal: true }, b: { reviewNoFinal: true } }
  longPoll(scen)
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, brief: false, slots: 4 }, scen, 6)
  const r = by(res)
  assert.equal(r.a.status, 'merged')
  assert.equal(r.b.status, 'merged')
  assert.equal(r.a.summary, 'done a', 'impl:a ended on the final the report agent delivered')
  assert.equal(r.b.summary, 'done b')

  const claims: string[] = scen.$claimPrompts
  assert.ok(claims.every(p => /at most 12 runs in total/.test(p)), 'every claim polls for WAIT_CALLS waits, a lane running or not')
  // One claim starts a, one polls for b while a runs (it polled several times, in one agent), one
  // answers done: under one claim agent per wait the second would be as many agents as polls.
  assert.equal(w.labels.filter(l => l === 'claim').length, 3, 'claim agents: ' + w.labels.join(' '))
  assert.ok(scen.$polls[1] >= 3, 'the claim agent polled many times in one agent: ' + scen.$polls)

  // a ended during the claim for b: its final and --done went out in a short agent, not with a claim.
  assert.equal(scen.$reportPrompts.length, 2, 'a and then b ended while a claim polled')
  const rep = scen.$reportPrompts[0]
  assert.ok(rep.indexOf('--lane a --box impl --kind final --once') > 0 && rep.includes('--record-only') && /--done a=merged /.test(rep), rep)
  assert.ok(rep.split('\n').every((l: string) => !l.includes(' claim ') || l.includes('--record-only')), 'the report agent claims nothing')
  assert.ok(w.labels.indexOf('report') < w.labels.indexOf('impl:b'), 'the report comes before b starts')
  for (const p of claims) assert.ok(!/--done a=/.test(p), 'no claim carries the lane the report agent recorded')
  assert.equal(w.state.a.status, 'merged')
})

const hotPlan = { lanes: [{ slug: 'a', issues: [1], hot: ['g'] }, { slug: 'b', issues: [2], hot: ['g'] }] }

test('49. A report agent that fails once is sent again at once: the lane\'s final and --done do not wait for the claim.', async () => {
  const scen: any = { $plan: hotPlan, a: { slowWatches: 1, reviewDelay: 6, reviewNoFinal: true }, b: { reviewNoFinal: true }, $reportFails: 1 }
  longPoll(scen)
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: hotPlan, brief: false, slots: 4 }, scen, 6)
  const r = by(res)
  assert.equal(r.a.summary, 'done a')
  assert.equal(r.b.status, 'merged')
  const reps: string[] = scen.$reportPrompts
  assert.ok(reps.length >= 3, 'a failed, a again, then b: ' + reps.length)
  assert.ok(/--done a=merged /.test(reps[0]) && /--done a=merged /.test(reps[1]), 'the second report carries the lane the first lost')
  assert.ok(w.labels.indexOf('report') < w.labels.indexOf('impl:b'), 'a is reported before b starts')
  assert.equal(w.labels.filter(l => l === 'report').length, reps.length)
})

test('49. Report agents that keep failing never hold a lane\'s final back, and the lane is still recorded with --done.', async () => {
  const scen: any = { $plan: hotPlan, a: { slowWatches: 1, reviewDelay: 6, reviewNoFinal: true }, b: { reviewNoFinal: true }, $reportFails: 3 }
  longPoll(scen)
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: hotPlan, brief: false, slots: 4 }, scen, 6)
  const r = by(res)
  assert.equal(r.a.summary, 'done a', 'impl:a ended on its final although the report agents failed')
  assert.equal(r.b.status, 'merged')
  assert.ok(scen.$reportPrompts.filter((p: string) => /--done a=merged /.test(p)).length >= 2, 'a was reported again after a failure')
  assert.equal(w.state.a.status, 'merged')
  assert.equal(w.state.b.status, 'merged')
})
