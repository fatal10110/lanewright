// Scenario 43 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/43-track-records-outcomes.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

test("43. A track run records the outcomes only the engine decided (skipped, failed, not started) in the lane state, through the barrier agent: no agent per lane.", async () => {
  // a is unresolved, so b is skipped; c's brief agent crashes, so the lane thunk throws: failed.
  const plan = { tracks: ['A'], waves: [
    { name: '1', lanes: [lane('a', 'A'), lane('b', 'A', { deps: ['a'] }), lane('c', 'A')] },
    { name: '2', lanes: [lane('d', 'A', { deps: ['b'] })] },
  ] }
  const scen: any = { a: { reviewRounds: 9 }, $throwOnce: ['brief:c'], $allPrompts: [] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, maxRounds: 2, restarts: 0 }, scen)
  const r = by(res)
  assert.equal(r.b.status, 'skipped')
  assert.equal(r.c.status, 'failed')
  assert.equal(r.d.status, 'skipped')
  assert.equal(w.state.b.status, 'skipped')
  assert.match(w.state.b.notes, /deps not merged: a/)
  assert.equal(w.state.c.status, 'failed')
  assert.match(w.state.c.notes, /agent crashed: brief:c/)
  assert.equal(w.state.d.status, 'skipped')
  assert.equal(w.state.a.status, 'unresolved', 'a lane a lifecycle ended keeps what its agents wrote')
  // No agent per lane: one barrier agent per wave carries the recording.
  assert.equal(w.labels.filter(l => l.startsWith('barrier:')).length, 2)
  assert.ok(!w.labels.some(l => /^(record|state|outcome)/.test(l)), w.labels.join(' '))
  assert.equal(scen.$allPrompts.filter((p: string) => / state --run \S+ --lane /.test(p) && /wave barrier/.test(p)).length, 2)

  // A lane the track never starts because the run is stopping is recorded as stopped; the lane that saw STOP is not (its agents did).
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const st = await run({ run: 'sim', track: 'A', plan: two, lanesPerTrack: 1 }, { $stop: true })
  assert.equal(st.w.state.b.status, 'stopped')
  assert.match(st.w.state.b.notes, /lane not started/)
  assert.notEqual((st.w.state.a || {}).notes, st.w.state.b.notes)

  // A relaunch: a lane recorded as skipped is checked again. Its dep still unmerged, it stays skipped;
  // once the dep has merged it runs (not refused as a finished lane).
  const dep = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('b', 'A', { deps: ['a'] })] }] }
  const still = await run({ run: 'sim', track: 'A', plan: dep, epoch: 'e2' }, { $status: ['a|awaiting_owner|||', 'b|skipped|||'] })
  assert.equal(by(still.res).b.status, 'skipped')
  const ok = await run({ run: 'sim', track: 'A', plan: dep, epoch: 'e3' }, { $status: ['a|merged||100|1', 'b|skipped|||'] })
  assert.equal(by(ok.res).b.status, 'merged')
  assert.ok(ok.w.labels.includes('drain:b'), 'the skipped lane is set active again before it starts')
})
