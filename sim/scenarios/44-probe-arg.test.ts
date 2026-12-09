// Scenario 44 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/44-probe-arg.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("44. The probe arg: the workflow that probes checks every role the run uses, once; probe:false skips the probes; a missing type still stops a probing workflow.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const probes = (w: any) => w.labels.filter((l: string) => l.startsWith('probe:'))
  // Default: any workflow probes the whole run's roles (a track does not use merge, the run does).
  const t = await run({ run: 'sim', track: 'A', plan: one }, {})
  assert.deepEqual(probes(t.w).sort(), ['probe:brief', 'probe:coord', 'probe:deliver', 'probe:impl', 'probe:merge', 'probe:review', 'probe:runner', 'probe:scout'])
  const m = await run({ run: 'sim', role: 'merger', plan: one }, { $take: [] })
  assert.deepEqual(probes(m.w).sort(), probes(t.w).sort(), 'the merger probes the same set: once each')
  // brief:false: no brief probe.
  const nb = await run({ run: 'sim', track: 'A', plan: one, brief: false }, {})
  assert.ok(!probes(nb.w).includes('probe:brief'))
  // probe:false: no probe agent at all, the lane runs.
  const off = await run({ run: 'sim', track: 'A', plan: one, probe: false }, {})
  assert.deepEqual(probes(off.w), [])
  assert.equal(off.res[0].status, 'merged')
  assert.deepEqual((await run({ run: 'sim', role: 'merger', plan: one, probe: false }, { $take: [] })).w.labels.filter((l: string) => l.startsWith('probe:')), [])
  // A missing type: the probing workflow stops the run; with probe:false it is not looked for.
  const sc: any = { $missing: ['lanewright:lw-merge', 'lw-merge'] }
  await assert.rejects(run({ run: 'sim', track: 'A', plan: one }, sc), /no agent type for the merge role is installed/)
  assert.ok(sc.$runStopped)
  const sc2: any = { $missing: ['lanewright:lw-merge', 'lw-merge'] }
  const quiet = await run({ run: 'sim', track: 'A', plan: one, probe: false }, sc2)
  assert.equal(quiet.res[0].status, 'merged')
  assert.ok(!sc2.$runStopped)
})
