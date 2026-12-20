// A worker that ends releases the lanes it still holds (#104): lw release-worker frees a claim that
// is not done (so another worker takes the lane in the same epoch), keeps one recorded done, and
// leaves another worker's or another epoch's claim alone.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Case, readJson, writeJson } from './ported/helpers.ts'

test('release-worker after --record-only --done: the unfinished claim is freed and another worker takes the lane, the recorded lane stays done', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
  c.env.LW_STATE = state
  writeJson(join(state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }, { slug: 'c', issues: [3] }] })
  const claim = (worker: string, ...extra: string[]) => c.cli(['claim', '--run', 'r', '--worker', worker, '--epoch', '2', '--wait', '0', ...extra])
  const saved = (slug: string) => readJson(join(state, 'r', 'lanes', slug, 'state.json'))
  assert.equal(claim('w1').lane, 'a')
  assert.equal(claim('w1', '--holding', 'a').lane, 'b')
  // w2 waits while w1 holds a and b, and takes c.
  assert.equal(claim('w2').lane, 'c')
  assert.equal(claim('w2', '--holding', 'c').wait, true, 'a and b are held by w1')
  // w1 finished a (merged) and ends without starting b: its finish agent records a, then releases.
  c.cli(['claim', '--run', 'r', '--worker', 'w1', '--epoch', '2', '--done', 'a=merged', '--record-only'])
  assert.deepEqual(c.cli(['release-worker', '--run', 'r', '--worker', 'w1', '--epoch', '2']).released, ['b'])
  assert.equal((saved('a').claim as any).done, true, 'the recorded lane keeps its done claim')
  assert.equal(saved('a').status, 'merged')
  assert.equal(saved('b').claim, null)
  assert.equal((saved('c').claim as any).worker, 'w2', 'another worker\'s claim is not touched')
  assert.equal(claim('w2', '--holding', 'c').lane, 'b', 'w2 takes the released lane without a relaunch')
  // Another epoch's claim is not released.
  assert.deepEqual(c.cli(['release-worker', '--run', 'r', '--worker', 'w2', '--epoch', '3']).released, [])
})

test('release-worker removes only its own worker\'s and epoch\'s finished marker (#148)', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
  c.env.LW_STATE = state
  writeJson(join(state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }] })
  for (const [w, e] of [['w1', '2'], ['w2', '2'], ['w1', '3']]) c.cli(['finish-track', '--run', 'r', '--track', w!, '--epoch', e!])
  c.cli(['release-worker', '--run', 'r', '--worker', 'w1', '--epoch', '2'])
  assert.equal(existsSync(join(state, 'r', 'tracks', '2', 'w1.finished')), false)
  assert.equal(existsSync(join(state, 'r', 'tracks', '2', 'w2.finished')), true)
  assert.equal(existsSync(join(state, 'r', 'tracks', '3', 'w1.finished')), true)
})
