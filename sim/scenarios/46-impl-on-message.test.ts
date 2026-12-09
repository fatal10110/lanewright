// Scenario 46 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/46-impl-on-message.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count, by } from '../harness.ts'

test("46. After a checkpoint past the first push a cheap watcher holds the implementation box: a clean one-round lane starts ONE implementation agent and a coordinator ends it; a review round starts a fresh agent only when its message arrives.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const base = { run: 'sim', track: 'A', plan: one, restarts: 0 }

  // Clean lane: no review round, merged at once.
  const sc: any = { ckptWhenAllowed: true, reviewRounds: 0, reviewDelay: 10 }
  const scen: any = { a: sc }
  const rc = await run(base, scen)
  assert.equal(rc.res[0].status, 'merged', JSON.stringify(rc.res[0]))
  assert.equal(rc.res[0].pr, 100)
  assert.equal(count(rc.w, 'impl:a'), 1, 'a clean lane never starts a second session-model agent')
  assert.ok(count(rc.w, 'implwatch:a') >= 1, 'the watcher held the box')
  assert.equal(count(rc.w, 'laneend:a'), 1, 'a coordinator ends the lane')
  assert.match(scen.$laneEnds[0], /--kind final --once .*--set status=merged ; .* worktree --run \S+ --lane a --remove/, 'it sends the final and removes the worktrees of a merged lane')
  assert.equal(rc.res[0].summary, 'checkpoint while allowed', 'the result carries the last implementation agent\'s summary (its checkpoint)')
  assert.equal(rc.res[0].history.some((h: string) => h.includes('checkpoint')), true)

  // The checkpoint returns before the watcher reports the first ready: still ONE session-model agent, the idle watcher takes over.
  const fast: any = { ckptWhenAllowed: true, ckptFast: true, reviewRounds: 0, reviewDelay: 10 }
  const rf = await run(base, { a: fast })
  assert.equal(rf.res[0].status, 'merged', JSON.stringify(rf.res[0]))
  assert.equal(count(rf.w, 'impl:a'), 1, 'an early checkpoint return starts no second agent')
  assert.equal(count(rf.w, 'laneend:a'), 1)
  assert.ok(count(rf.w, 'implwatch:a') >= 1)

  // One review round: the message starts the second agent; it is the only one started for it.
  const sr: any = { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }
  const rr = await run({ ...base, maxCheckpoints: 1 }, { a: sr })
  assert.equal(rr.res[0].status, 'merged', JSON.stringify(rr.res[0]))
  assert.equal(count(rr.w, 'impl:a'), 2)
  assert.equal(rr.res[0].summary, 'done a', 'the agent that ended on the final reports')
  assert.ok(sr.prompts[1].includes('RESUME:'), 'the same resume prompt as a handover')
  assert.equal(count(rr.w, 'laneend:a'), 0, 'an implementation agent took the final itself')
  assert.ok(rr.w.labels.indexOf('implwatch:a') < rr.w.labels.indexOf('impl:a#2'), 'the watcher runs before the second agent')

  // A worker's lane ends the same way: the final is not deferred to a claim agent, nothing waits for an implementation agent.
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const ws: any = { $plan: plan, a: { ckptWhenAllowed: true, reviewRounds: 0, reviewDelay: 10 } }
  const rw = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, brief: false }, ws, 4)
  assert.equal(by(rw.res).a.status, 'merged', JSON.stringify(rw.res))
  assert.equal(count(rw.w, 'impl:a'), 1)
  assert.equal(count(rw.w, 'laneend:a'), 1)
})
