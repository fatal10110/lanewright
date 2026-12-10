// Scenario 53 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/53-lane-steps-refused.test.ts).
// The lane's own coordinator steps (#124, second half): an agent that refuses its commands returns
// empty lines and runs nothing. The engine checks the field each agent echoes, runs the step once more
// with a fresh agent, and then logs (the final, the lane end, the give-up notice, the retire marker, the
// stop: the lane's outcome is decided, or the step only cleans up) or fails the lane loudly (the retry
// drain: stale messages of the earlier run would end the new implementation agent at once). A refused
// final never leaves the lane waiting for its implementation agent up to maxIdleMin.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE, lane, count, within } from '../harness.ts'

const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const idles = (n: number) => Array.from({ length: n }, () => ({ $reply: { events: [], timeout: true, stop: false } }))

// One run on a fresh world, keeping the engine's log; a failure of the run comes back as `error`.
async function go(args: any, scen: any, cap = 2, preload: string[] = []) {
  const w: any = world(cap, scen)
  for (const slug of preload) w.preload(slug, 'impl', 'final')
  const logs: string[] = []
  const a = Object.assign({ run: 'sim', profile: PROFILE, brief: false, epoch: '2' }, args)
  const settled = await within(
    engine()(a, w.agent, w.parallel, (m: string) => { logs.push(m) }, () => {}).then((res: any) => ({ res }), (error: any) => ({ error })),
    () => 'deadlock or hang: ' + w.labels.slice(-8).join(' > '))
  return { w, logs, ...settled } as { w: any, logs: string[], res?: any, error?: any }
}
const track = { track: 'A', plan: one }

test('53a. The final-delivery agent refuses once: a fresh agent sends it, the implementation agent ends and the lane is merged.', async () => {
  const scen: any = { a: { reviewNoFinal: true }, $finalRefuses: 1 }
  const { w, res, logs, error } = await go(track, scen)
  assert.equal(error, undefined)
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('final:')), ['final:a', 'final:a:retry'])
  assert.equal(scen.$finalPrompts.length, 2)
  assert.ok(logs.some((l) => /a: the final agent did not return the lw send output/.test(l)), logs.join('\n'))
  assert.equal(res[0].summary, 'done a', 'the implementation agent got its final and its summary is in the result')
})

test('53b. The final-delivery agent refuses twice: it is logged, and the lane ends without waiting for its implementation agent.', async () => {
  const scen: any = { a: { reviewNoFinal: true }, $finalRefuses: 2 }
  const { w, res, logs, error } = await go(track, scen)
  assert.equal(error, undefined, 'the lane\'s outcome is decided: no throw')
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.equal(scen.$finalPrompts.length, 2, 'one retry, not more')
  assert.equal(count(w, 'impl:a'), 1)
  assert.ok(logs.some((l) => /a: the final-delivery agent twice returned without the output of lw send.*does not wait for its implementation agent/.test(l)), logs.join('\n'))
})

// Scenario 52's shape: b waits on a, so a ends while the claim polls and its final goes out directly once two report agents failed.
test('53c. A worker whose report agents and final-delivery agent all refuse hands the final to its next coordinator agent, and the run ends.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1], hot: ['g'] }, { slug: 'b', issues: [2], hot: ['g'] }] }
  const scen: any = { $plan: plan, a: { slowWatches: 1, reviewDelay: 6, reviewNoFinal: true }, b: { reviewNoFinal: true }, $reportRefuses: 3, $finalRefuses: 2 }
  scen.$claimTamper = async (_n: number, prompt: string, fake: () => Promise<any>) => {
    const calls = Number(prompt.match(/at most (\d+) runs in total/)![1])
    let r: any
    for (let i = 0; i < calls; i++) { r = await fake(); if (!r.wait) break }
    return r
  }
  const { w, res, error, logs } = await go({ role: 'worker', worker: 'w1', workers: ['w1'], plan, slots: 4 }, scen, 6)
  assert.equal(error, undefined)
  assert.deepEqual(res.map((x: any) => x.status).sort(), ['merged', 'merged'])
  assert.ok(logs.some((l) => /a: the final-delivery agent twice returned/.test(l)), logs.join('\n') + '\n' + w.labels.join(' > '))
  assert.equal(res.find((x: any) => x.slug === 'a').summary, 'done a', 'the final still reached impl:a through a later coordinator agent')
})

test('53d. The lane-end agent refuses once: a fresh agent ends the lane and removes the worktrees of a merged lane.', async () => {
  const scen: any = { a: { ckptWhenAllowed: true, reviewRounds: 0, reviewDelay: 10 }, $laneEndRefuses: 1 }
  const { w, res, logs, error } = await go({ ...track, restarts: 0 }, scen)
  assert.equal(error, undefined)
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('laneend')), ['laneend:a', 'laneend:a:retry'])
  assert.match(scen.$laneEnds[1], / worktree --run \S+ --lane a --remove/)
  assert.ok(logs.some((l) => /the laneend agent did not return the lw worktree --remove output/.test(l)), logs.join('\n'))
})

test('53e. The lane-end agent refuses twice: it is logged with the worktrees named, the lane still ends and the watcher is not waited out.', async () => {
  const scen: any = { a: { ckptWhenAllowed: true, reviewRounds: 0, reviewDelay: 10 }, $laneEndRefuses: 2 }
  const { res, logs, error } = await go({ ...track, restarts: 0 }, scen)
  assert.equal(error, undefined)
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.ok(logs.some((l) => /the lane-end agent twice returned without the output of lw worktree --remove.*worktrees of the merged lane may be left/.test(l)), logs.join('\n'))
})

test('53f. The give-up notice agent refuses once: a fresh agent sends it and the review agent returns blocked.', async () => {
  const s1: any = { a: { implGivesUp: true, reviewRounds: 1 }, $giveupRefuses: 1 }
  const p1 = await go({ ...track, restarts: 2 }, s1)
  assert.equal(p1.res[0].status, 'failed', JSON.stringify(p1.res[0]))
  assert.deepEqual(p1.w.labels.filter((l: string) => l.startsWith('giveup')), ['giveup:a', 'giveup:a:retry'])
  assert.deepEqual(s1.$blocked.map((b: any) => b.reason), ['implementation agent exited too often'])
})

const retry = { track: 'A', plan: one, retry: ['a'] }
const retried = (extra: any) => ({ a: { reviewRounds: 1 }, $status: ['a|unresolved|fix|100|2'], ...extra })

test('53g. The retry drain agent refuses once: a fresh agent drains the earlier run\'s messages and the lane runs.', async () => {
  const scen: any = retried({ $drainRefuses: 1 })
  const { w, res, logs, error } = await go(retry, scen, 2, ['a', 'a'])
  assert.equal(error, undefined)
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('drain')), ['drain:a', 'drain:a:retry'])
  assert.equal(scen.$drainPrompts.length, 2)
  assert.ok(w.labels.indexOf('drain:a:retry') < w.labels.indexOf('impl:a'), 'drained before the agents start')
  assert.ok(logs.some((l) => /a: the drain agent did not return the lw state output/.test(l)), logs.join('\n'))
})

test('53h. The retry drain agent refuses twice: the lane fails loudly and no implementation agent starts on the stale final.', async () => {
  const scen: any = retried({ $drainRefuses: 2 })
  const { w, res, error } = await go(retry, scen, 2, ['a', 'a'])
  assert.equal(error, undefined, 'the track returns the failed lane')
  assert.equal(res[0].status, 'failed', JSON.stringify(res[0]))
  assert.match(res[0].notes, /a: the retry drain agent twice returned without the output of lw state/)
  assert.equal(scen.$drainPrompts.length, 2, 'one retry, not more')
  assert.equal(count(w, 'impl:a'), 0)
})

test('53i. The retire agent refuses twice: the marker failure is logged and the broker still returns.', async () => {
  const scen: any = { $take: idles(100), $retireRefuses: 2 }
  const { res, w, logs } = await go({ role: 'merger', plan: { tracks: ['A'], waves: [] }, agentLimit: 20 }, scen)
  assert.equal(res.limit, true)
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('retire')), ['retire', 'retire:retry'])
  assert.ok(logs.some((l) => /merge broker: the limit marker was not written.*twice returned without the output of lw retire/.test(l)), logs.join('\n'))
})

test('53j. The stop agent of a failing broker refuses once: a fresh agent stops the run and the broker ends; the answer must carry "stop".', async () => {
  const scen: any = { $takeFails: 30, $stopRefuses: 1, $take: [] }
  const { res, w } = await go({ role: 'merger', plan: { tracks: ['A'], waves: [] } }, scen)
  assert.ok(scen.$runStopped, 'the run is stopped')
  assert.deepEqual(w.labels.filter((l: string) => l.startsWith('stop')), ['stop', 'stop:retry'])
  assert.ok(res && !res.limit)
})
