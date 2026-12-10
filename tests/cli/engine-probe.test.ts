// The probe run arg (src/engine/context.ts, src/engine/main.ts): on by default, off with probe:false;
// the roles a probing workflow checks are the whole run's, whatever its own role.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildContext } from '../../src/engine/context.ts'
import { rolesUsed } from '../../src/engine/main.ts'
import type { Runtime } from '../../src/engine/runtime.ts'

const PROFILE = { repo: 'acme/widgets', root: '/repo', worktrees: '/wt', state: '/wt/.lanewright', cli: '/plugin/cli/lw.mjs' }
const ARGS = { run: 'r1', role: 'track', track: 't1', profile: PROFILE, plan: { tracks: ['t1'], waves: [{ lanes: [{ slug: 'a', track: 't1' }] }] } }
const rt: Runtime = { agent: async () => null, parallel: async (t) => Promise.all(t.map((f) => f())), log: () => {}, phase: () => {} }

test('probe: true unless the arg is false', () => {
  assert.equal(buildContext(ARGS, rt).PROBE, true)
  assert.equal(buildContext({ ...ARGS, probe: false }, rt).PROBE, false)
  assert.equal(buildContext({ ...ARGS, probe: true }, rt).PROBE, true)
})

test('every workflow probes the roles of the whole run, brief only when it is on', () => {
  const roles = (a: any) => rolesUsed(buildContext(a, rt)).filter(Boolean)
  const track = roles(ARGS)
  assert.deepEqual(roles({ ...ARGS, role: 'merger' }), track)
  for (const r of ['coord', 'merge', 'deliver', 'brief', 'impl', 'review']) assert.ok(track.includes(r), r)
  assert.ok(!roles({ ...ARGS, brief: false }).includes('brief'))
})
