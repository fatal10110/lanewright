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
    this.noGh()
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

// #136: in a graph run, a skipped lane whose deps have landed since is started by a worker's next
// claim, and will ask for its merge: the merger does not end on it while a listed worker runs.
const graph = (c: TakeCase, lanes: Array<{ slug: string, deps?: string[] }>) =>
  writeJson(join(c.state, 'r', 'plan.json'), { lanes: lanes.map((l) => ({ issues: [1], ...l })) })

test('graph: a skipped lane whose dep has landed holds the merger while a listed worker has not finished', (t) => {
  const c = new TakeCase(t)
  graph(c, [{ slug: 'a' }, { slug: 'b', deps: ['a'] }, { slug: 'c', deps: ['b'] }])
  c.put('a', { status: 'merged' })
  c.put('b', { status: 'skipped', notes: 'deps did not land: a' })
  c.put('c', { status: 'skipped', notes: 'deps did not land: b' })
  assert.deepEqual(c.take(['--tracks', 'w1'], 0.5), { events: [], timeout: true, stop: false }, 'b and c run at w1\'s next claim')
  c.cli(['finish-track', '--run', 'r', '--epoch', '1', '--track', 'w1'])
  assert.equal(c.take(['--tracks', 'w1']).stop, true, 'once every worker finished, nothing will start them in this epoch')
})

test('graph: a skipped lane behind a dead dep does not hold the merger; a take without --tracks keeps the lane-only rule', (t) => {
  const c = new TakeCase(t)
  graph(c, [{ slug: 'a' }, { slug: 'b', deps: ['a'] }, { slug: 'c', deps: ['b'] }, { slug: 'd' }])
  c.put('a', { status: 'failed' })
  c.put('b', { status: 'skipped', notes: 'deps did not land: a' })
  c.put('c', { status: 'skipped', notes: 'deps did not land: b' })
  c.put('d', { status: 'merged' })
  assert.equal(c.take(['--tracks', 'w1']).stop, true, 'a failed dep: b and c stay skipped')
  c.put('a', { status: 'merged' })
  assert.equal(c.take([]).stop, true, 'no worker list: the lane-only rule, as before (#123)')
  assert.equal(c.take(['--tracks', 'w1'], 0.5).stop, false)
})

test('waves: a skipped lane waits for a new epoch, so it never holds the merger', (t) => {
  const c = new TakeCase(t)
  writeJson(join(c.state, 'r', 'plan.json'), { tracks: ['A'], waves: [{ name: '1', lanes: [{ slug: 'a', track: 'A', issues: [1] }, { slug: 'b', track: 'A', issues: [2], deps: ['a'] }] }] })
  c.put('a', { status: 'merged' })
  c.put('b', { status: 'skipped' })
  assert.equal(c.take(['--tracks', 'A']).stop, true)
})
