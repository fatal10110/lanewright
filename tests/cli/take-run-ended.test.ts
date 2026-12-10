// lw take ends the broker when every planned lane is finished (#123), the rule lw watch calls `ended`.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const HEAD = 'a'.repeat(40)

class TakeCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent', base: 'main', branch: 'wf/{slug}' })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
  }

  plan(...slugs: string[]) {
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: slugs.map((slug) => ({ slug, issues: [1] })) })
  }

  put(slug: string, st: Record<string, unknown>) {
    mkdirSync(join(this.state, 'r', 'lanes', slug), { recursive: true })
    writeJson(join(this.state, 'r', 'lanes', slug, 'state.json'), { lane: slug, ...st })
  }

  take(extra: string[] = [], wait = 2): Json {
    return this.cli(['take', '--run', 'r', '--broker', 'merge', '--epoch', '1', '--wait', wait, ...extra])
  }
}

test('every planned lane finished: the take stops, with no worker tracks given', (t) => {
  const c = new TakeCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'merged' })
  c.put('b', { status: 'failed' })
  assert.deepEqual(c.take(), { events: [], timeout: false, stop: true })
})

test('a lane still active, not yet claimed, or stopped: no stop (the wait times out)', (t) => {
  const c = new TakeCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'merged' })
  assert.deepEqual(c.take([], 0.5), { events: [], timeout: true, stop: false }, 'b has no state')
  c.put('b', { status: 'active', stage: 'merge' })
  assert.equal(c.take([], 0.5).stop, false)
  c.put('b', { status: 'stopped' })
  assert.equal(c.take([], 0.5).stop, false, 'a stopped lane is resumed by a relaunch')
})

test('no plan: the take never ends on its own', (t) => {
  const c = new TakeCase(t)
  c.put('a', { status: 'merged' })
  assert.deepEqual(c.take([], 0.5), { events: [], timeout: true, stop: false })
})

test('a request waiting is served before the run counts as ended', (t) => {
  const c = new TakeCase(t)
  c.plan('a')
  c.put('a', { status: 'merged' })
  writeJson(join(c.state, 'r', 'requests', 'new', 'a-1.json'), { id: 'a-1', type: 'merge', from: 'a/review', question: '{}', worktree: '', ts: 1 })
  const r = c.take()
  assert.equal(r.stop, false)
  assert.deepEqual((r.events as Json[]).map((e) => (e as { id: string }).id), ['a-1'])
  // Taken and not answered yet: a merge in flight keeps the broker taking.
  assert.deepEqual(c.take([], 0.5), { events: [], timeout: true, stop: false })
  // Answered: the take stops.
  mkdirSync(join(c.state, 'r', 'answers'), { recursive: true })
  c.cli(['answer', '--run', 'r', '--id', 'a-1'], { input: 'merged' })
  assert.equal(c.take().stop, true)
})

test('a lane waiting for the owner: the take stops, an owner approval then relaunches the merger and its merge is served', (t) => {
  const c = new TakeCase(t)
  c.plan('a', 'b')
  c.put('a', { status: 'merged' })
  c.put('b', { status: 'awaiting_owner', stage: 'owner', pr: 7 })
  assert.equal(c.take().stop, true)
  const ap = c.cli(['owner-approve', '--run', 'r', '--lane', 'b', '--pr', '7', '--head', HEAD])
  assert.equal(ap.approved, true)
  assert.equal(ap.merger_alive, false, 'the ended merger no longer counts as alive: the run skill relaunches it')
  const r = c.take(['--requeue'])
  assert.equal(r.stop, false)
  assert.deepEqual((r.events as Json[]).map((e) => (e as { from: string }).from), ['b/owner'])
})

test('a call shorter than two polls (the engine confirm wait) still stops when the run ended on every poll', (t) => {
  const c = new TakeCase(t)
  c.env.LW_POLL = '1'
  c.plan('a')
  c.put('a', { status: 'merged' })
  assert.deepEqual(c.take([], 0.2), { events: [], timeout: false, stop: true })
  c.put('a', { status: 'active', stage: 'merge' })
  assert.deepEqual(c.take([], 0.2), { events: [], timeout: true, stop: false })
})
