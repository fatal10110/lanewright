// Scenario 52 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/52-claim-steps-refused.test.ts).
// Coordinator steps whose agent refuses its commands (#124) return empty lines and run nothing:
// the engine must not count them done. The worker's release at start and the lane report that
// records --done (--record-only) each run once more with a fresh agent; the last wave's barrier
// agent (finish-track) too, then the track fails loudly. Every run still ends.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, lane, within } from '../harness.ts'

// What lw claim's long poll does (scenario 49): b waits on a, so a ends while the claim polls and gets a report agent.
const longPoll = (scen: any) => {
  scen.$claimTamper = async (_n: number, prompt: string, fake: () => Promise<any>) => {
    const calls = Number(prompt.match(/at most (\d+) runs in total/)![1])
    let r: any
    for (let i = 0; i < calls; i++) { r = await fake(); if (!r.wait) break }
    return r
  }
}
const hotPlan = { lanes: [{ slug: 'a', issues: [1], hot: ['g'] }, { slug: 'b', issues: [2], hot: ['g'] }] }
const worker = (plan: any) => ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, brief: false, slots: 4 })
const reportScen = (extra: any) => { const s: any = { $plan: hotPlan, a: { slowWatches: 1, reviewDelay: 6, reviewNoFinal: true }, b: { reviewNoFinal: true }, ...extra }; longPoll(s); return s }

// One run on a fresh world, keeping the engine's log; a failure of the run comes back as `error`.
async function run(args: any, scen: any, cap = 2) {
  const w: any = world(cap, scen)
  const logs: string[] = []
  const a = Object.assign({}, args, { profile: PROFILE, epoch: '2' })
  const settled = await within(
    engine()(a, w.agent, w.parallel, (m: string) => { logs.push(m) }, () => {}).then((res: any) => ({ res }), (error: any) => ({ error })),
    () => 'deadlock or hang: ' + w.labels.slice(-8).join(' > '))
  w.logs = logs
  return { w, ...settled } as { w: any, res?: any, error?: any }
}

test('52a. The release agent refuses once: the step runs again with a fresh agent and the worker goes on.', async () => {
  const scen: any = { $plan: hotPlan, $releaseRefuses: 1 }
  const { res, w } = await run(worker(hotPlan), scen, 4)
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('release')), ['release', 'release:retry'])
  assert.equal(scen.$releasePrompts.length, 2)
  assert.equal(scen.$coord.filter((c: string) => c === 'release w1').length, 2, 'release ran once at start (second agent) and once at the end')
  assert.deepEqual(res.map((x: any) => x.status).sort(), ['merged', 'merged'])
})

test('52b. The release agent refuses twice: it is logged loudly, not fatal, and the run ends.', async () => {
  const scen: any = { $plan: hotPlan, $releaseRefuses: 2 }
  const { res, w } = await run(worker(hotPlan), scen, 4)
  assert.equal(scen.$releasePrompts.length, 2, 'one retry, not more')
  assert.deepEqual(res.map((x: any) => x.status).sort(), ['merged', 'merged'])
  assert.equal(w.logs.filter((l: string) => /release agent twice returned without the output of release-worker/.test(l)).length, 1, w.logs.join('\n'))
})

test('52c. The report agent refuses once: a second report agent records --done, the lane ends merged.', async () => {
  const scen = reportScen({ $reportRefuses: 1 })
  const { res, w } = await run(worker(hotPlan), scen, 6)
  assert.deepEqual(res.map((x: any) => x.status).sort(), ['merged', 'merged'])
  assert.ok(scen.$reportPrompts.length >= 2, 'the refused report and its retry')
  assert.ok(scen.$reportPrompts.slice(0, 2).every((p: string) => /--done a=merged /.test(p)), 'the retry reports the same lane again')
  assert.equal(w.state.a.status, 'merged')
  assert.ok(w.logs.some((l: string) => /report agent did not return the --record-only output/.test(l)), w.logs.join('\n'))
})

test('52d. The report agents keep refusing: the finals go out directly, --done rides with the claim, and the run ends.', async () => {
  const scen = reportScen({ $reportRefuses: 3 })
  const { res, w } = await run(worker(hotPlan), scen, 6)
  assert.deepEqual(res.map((x: any) => x.status).sort(), ['merged', 'merged'])
  assert.equal(res.find((x: any) => x.slug === 'a').summary, 'done a', 'the final still reached impl:a')
  assert.equal(w.state.a.status, 'merged')
  assert.ok(w.logs.some((l: string) => /the finals go out directly and --done rides with the claim/.test(l)), w.logs.join('\n'))
})

const wavePlan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }, { name: '2', lanes: [lane('b', 'A')] }] }

test('52e. The last-wave barrier agent passes but refuses finish-track once: a fresh barrier agent runs the step again.', async () => {
  const scen: any = { $barrierRefuses: 1 }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: wavePlan }, scen)
  assert.deepEqual(res.map((x: any) => x.status), ['merged', 'merged'])
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('barrier')), ['barrier:w1', 'barrier:w2', 'barrier:w2:retry'])
  assert.deepEqual(scen.$finished, ['A'], 'finish-track ran once, by the second agent')
  assert.ok(w.logs.some((l: string) => /barrier agent of the last wave did not return the finish-track output/.test(l)), w.logs.join('\n'))
})

test('52f. The last-wave barrier agent refuses finish-track twice: the track fails loudly and the run ends.', async () => {
  const scen: any = { $barrierRefuses: 2 }
  const { res, error } = await run({ run: 'sim', track: 'A', plan: wavePlan }, scen)
  assert.equal(res, undefined, 'the track did not return as if it had finished')
  assert.match(String(error && error.message), /track A: the barrier agent of the last wave twice returned without the output of finish-track/)
  assert.equal(scen.$barrierPrompts.filter((p: string) => / finish-track /.test(p)).length, 2, 'one retry, not more')
  assert.equal((scen.$finished || []).length, 0)
})
