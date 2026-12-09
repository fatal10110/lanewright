// lw state --set and lw claim print a lane's `touched` as a count plus its outside_touches (#88); the
// list stays in state.json and in a plain lw state.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, readJson, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const lane = (slug: string, kw: Record<string, unknown> = {}) => ({ slug, issues: [1], ...kw })

class HoldCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
  }

  plan(lanes: unknown[]) {
    writeJson(join(this.state, 'r', 'plan.json'), { lanes })
  }

  claim(worker = 'w1', ...extra: string[]): Json {
    return this.cli(['claim', '--run', 'r', '--worker', worker, '--wait', '0', ...extra])
  }

  /** Write a lane's state as the other commands leave it. */
  put(slug: string, st: Record<string, unknown>) {
    mkdirSync(join(this.state, 'r', 'lanes', slug), { recursive: true })
    writeJson(join(this.state, 'r', 'lanes', slug, 'state.json'), { lane: slug, ...st })
  }

  st(slug: string): Json {
    return this.cli(['state', '--run', 'r', '--lane', slug])
  }
}

const many = (n: number) => Array.from({ length: n }, (_, i) => `src/a/file-${i}.ts`)

test('state --set prints touched as a count and the outside paths; state.json and a plain state keep the list', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] })])
  const inside = many(300)
  const touched = [...inside, 'docs/x.md', 'cfg/y.json']
  c.put('a', { status: 'active', stage: 'impl', pr: 7, round: 1, notes: 'n', touched, touched_head: 'abc1234' })
  const r = c.raw(['state', '--run', 'r', '--lane', 'a', '--set', 'round=2'])
  const got = JSON.parse(r.stdout) as Json
  assert.ok(r.stdout.length < 600, `bounded output, got ${r.stdout.length} bytes`)
  assert.equal(got.touched, 302)
  assert.deepEqual(got.outside_touches, ['docs/x.md', 'cfg/y.json'])
  for (const [k, v] of Object.entries({ status: 'active', stage: 'impl', pr: 7, round: 2, notes: 'n', touched_head: 'abc1234' })) assert.equal(got[k], v, k)
  assert.deepEqual(readJson(join(c.state, 'r', 'lanes', 'a', 'state.json')).touched, touched, 'state.json keeps the list')
  assert.deepEqual(c.st('a').touched, touched, 'a plain lw state keeps the list')
  assert.equal(c.st('a').outside_touches, undefined)
})

test('state --set without outside paths, without a plan lane or without touched prints no outside_touches', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('free')])
  c.put('a', { status: 'active', touched: many(3) })
  c.put('free', { status: 'active', touched: ['x.ts'] }) // declares no touches: no outside
  c.put('none', { status: 'active', touched: ['x.ts'] }) // not in the plan
  c.put('empty', { status: 'active' })
  const set = (slug: string) => c.cli(['state', '--run', 'r', '--lane', slug, '--set', 'round=1'])
  assert.deepEqual([set('a').touched, set('a').outside_touches], [3, undefined])
  assert.deepEqual([set('free').touched, set('free').outside_touches], [1, undefined])
  assert.deepEqual([set('none').touched, set('none').outside_touches], [1, undefined])
  assert.equal(set('empty').touched, undefined, 'a state without touched gains none')
})

test('send --set prints no touched list', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] })])
  c.put('a', { status: 'active', touched: many(200) })
  const r = c.raw(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'ready', '--data', '{}', '--set', 'stage=review'])
  assert.deepEqual(JSON.parse(r.stdout), { seq: 1 })
  assert.deepEqual(c.st('a').touched, many(200))
})

test('claim prints prev with touched as a count and the outside paths; prev_line is unchanged', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] })])
  const touched = [...many(150), 'docs/x.md']
  c.put('a', { status: 'failed', stage: 'review', pr: 7, round: 2, head: 'abc1234', touched, claim: { worker: 'w9', epoch: '0', done: true } })
  const got = c.claim('w1', '--epoch', '1', '--retry', 'a') as { prev: Json, prev_line: string, lane: string }
  assert.equal(got.lane, 'a')
  assert.equal(got.prev.touched, 151)
  assert.deepEqual(got.prev.outside_touches, ['docs/x.md'])
  assert.deepEqual([got.prev.stage, got.prev.pr, got.prev.round, got.prev.status, got.prev.head], ['review', 7, 2, 'failed', 'abc1234'])
  assert.match(got.prev_line, /failed/)
  assert.ok(JSON.stringify(got).length < 1200, 'bounded claim answer')
  assert.deepEqual(readJson(join(c.state, 'r', 'lanes', 'a', 'state.json')).touched, touched, 'state.json keeps the list')
})
