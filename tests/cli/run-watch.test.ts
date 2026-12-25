// lw watch: the next change of a run, reported once (#52).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, readJson, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

class WatchCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
    this.noGh()
  }

  plan(...slugs: string[]) {
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: slugs.map((slug) => ({ slug, issues: [1] })) })
  }

  put(slug: string, st: Record<string, unknown>) {
    mkdirSync(join(this.state, 'r', 'lanes', slug), { recursive: true })
    writeJson(join(this.state, 'r', 'lanes', slug, 'state.json'), { lane: slug, ...st })
  }

  watch(wait = 0): Json {
    return this.cli(['watch', '--run', 'r', '--wait', wait])
  }
}

test('nothing changed: --wait 0 returns at once with an empty, timed out result', (t) => {
  const c = new WatchCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'active', stage: 'impl' })
  assert.deepEqual(c.watch(), { changes: [], ended: false, timeout: true })
})

test('a lane that reached a status other than active is reported once', (t) => {
  const c = new WatchCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'active' })
  c.put('b', { status: 'blocked', notes: 'needs the owner' })
  const r = c.watch()
  assert.deepEqual(r.changes, [{ lane: 'b', event: 'status', status: 'blocked', notes: 'needs the owner' }])
  assert.equal(r.timeout, false)
  assert.deepEqual(c.watch(), { changes: [], ended: false, timeout: true }, 'the cursor holds it back')
  c.put('a', { status: 'stalled' })
  assert.deepEqual(c.watch().changes.map((x: Json) => [x.lane, x.status]), [['a', 'stalled']])
})

test('a lane that goes back to active and returns to the same status is reported again', (t) => {
  const c = new WatchCase(t)
  c.plan('a')
  c.put('a', { status: 'merge_blocked' })
  assert.deepEqual(c.watch().changes.map((x: Json) => x.status), ['merge_blocked'])
  c.put('a', { status: 'active' })
  assert.deepEqual(c.watch(), { changes: [], ended: false, timeout: true })
  c.put('a', { status: 'merge_blocked' })
  assert.deepEqual(c.watch().changes.map((x: Json) => x.status), ['merge_blocked'])
})

test('an active lane is reported when it gets its first PR, not for later rounds', (t) => {
  const c = new WatchCase(t)
  c.plan('a')
  c.put('a', { status: 'active', stage: 'impl' })
  assert.deepEqual(c.watch().changes, [])
  c.put('a', { status: 'active', stage: 'review', pr: 12, round: 0 })
  assert.deepEqual(c.watch().changes, [{ lane: 'a', event: 'pr', status: 'active', stage: 'review', pr: 12, round: 0 }])
  c.put('a', { status: 'active', stage: 'review', pr: 12, round: 2 })
  assert.deepEqual(c.watch().changes, [])
})

test('a lane waiting on an unmerged holder is reported once, and again only when the wait changes', (t) => {
  const c = new WatchCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'ready', pr: 7 })
  c.put('b', { waits_on: { lane: 'a', why: 'touches src/x' } })
  const r = c.watch()
  assert.deepEqual(r.changes.filter((x: Json) => x.lane === 'b'),
    [{ lane: 'b', event: 'waiting', status: 'pending', waits_on: 'a: touches src/x' }])
  assert.deepEqual(c.watch().changes, [])
  c.put('b', { waits_on: { lane: 'a', why: 'touches src/y' } })
  assert.equal(c.watch().changes[0].waits_on, 'a: touches src/y')
  c.put('a', { status: 'merged', pr: 7 })
  c.put('b', { waits_on: { lane: 'a', why: 'touches src/y' } })
  const merged = c.watch().changes
  assert.deepEqual(merged.map((x: Json) => x.lane), ['a'], 'b no longer waits: nothing to report for it')
})

test('the run ends when every planned lane is finished; a stopped lane is not', (t) => {
  const c = new WatchCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'merged' })
  c.put('b', { status: 'stopped' })
  assert.equal(c.watch().ended, false)
  c.put('b', { status: 'no_change' })
  const r = c.watch()
  assert.equal(r.ended, true)
  assert.deepEqual(r.changes.map((x: Json) => x.lane), ['b'])
  assert.deepEqual(c.watch(), { changes: [], ended: true, timeout: false }, 'an ended run returns at once, every time')
})

test('a run with no plan never ends', (t) => {
  const c = new WatchCase(t)
  c.put('a', { status: 'merged' })
  assert.equal(c.watch().ended, false)
})

test('a stopping run returns at once, with stop', (t) => {
  const c = new WatchCase(t)
  c.plan('a')
  c.put('a', { status: 'active' })
  writeFileSync(join(c.state, 'r', 'STOP'), '')
  assert.deepEqual(c.watch(5), { changes: [], ended: false, timeout: false, stop: true })
})

test('it waits for a change and returns when one happens', async (t) => {
  const c = new WatchCase(t)
  c.plan('a')
  c.put('a', { status: 'active' })
  const p = c.cliAsync(['watch', '--run', 'r', '--wait', 30])
  await new Promise((r) => setTimeout(r, 600))
  c.put('a', { status: 'merged' })
  const r = await p
  assert.equal(r.changes[0].status, 'merged')
  assert.equal(r.ended, true)
  assert.equal(readJson(join(c.state, 'r', 'watch.json')).a.status, 'merged', 'the cursor is kept in the run directory')
})
