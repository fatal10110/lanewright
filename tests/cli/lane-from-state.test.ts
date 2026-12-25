// A lane added to a running run (#168): lw claim reads the stored plan again while it waits, lw
// lane-def prints a lane's entry, and a worker launched without a base fix lane is never told held.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { laneDigest } from '../../src/shared/names.ts'
import { Case, writeJson } from './ported/helpers.ts'

function setup(t: any, lanes: object[]) {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
  c.env.LW_STATE = state
  const plan = (l: object[]) => writeJson(join(state, 'r', 'plan.json'), { lanes: l })
  plan(lanes)
  return { c, state, plan }
}
const claim = (worker: string, wait = '0') => ['claim', '--run', 'r', '--worker', worker, '--epoch', '1', '--wait', wait]

test('a waiting claim takes a lane added to plan.json meanwhile', async (t) => {
  const { c, plan } = setup(t, [{ slug: 'a', issues: [1] }])
  assert.equal(c.cli(claim('w1')).lane, 'a')
  const add = sleep(1000).then(() => plan([{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }]))
  const got = await c.cliAsync(claim('w2', '10'))
  await add
  assert.equal(got.lane, 'b')
})

test('lane-def prints the stored entry and its digest, and refuses an unknown lane', (t) => {
  const def = { slug: 'b', issues: [2], labels: ['safety'], tasks: ['say "hi" é'] }
  const { c } = setup(t, [{ slug: 'a', issues: [1] }, def])
  const got = c.cli(['lane-def', '--run', 'r', '--lane', 'b'])
  assert.deepEqual(got.def, def)
  assert.equal(got.digest, laneDigest(def))
  assert.notEqual(got.digest, laneDigest({ ...def, labels: [] }))
  assert.equal(laneDigest({ b: 1, a: [2] }), laneDigest({ a: [2], b: 1 }), 'key order does not matter')
  const no = c.raw(['lane-def', '--run', 'r', '--lane', 'z'])
  assert.notEqual(no.status, 0)
  assert.match(no.stdout + no.stderr, /no lane z/)
})
