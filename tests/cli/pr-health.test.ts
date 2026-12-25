// A conflicting PR runs no CI: the merger's take loop, watch and status read the open PRs'
// mergeable_state, the lane is told once, a `ready` for a conflicting PR is held, and a head whose
// required checks never started is reported.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeFakeGh, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const HEAD = 'a'.repeat(40)
const NEXT = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const BASE2 = 'd'.repeat(40)

class PrCase extends Case {
  readonly fake = join(this.tmp, 'fakegh')
  state = ''

  constructor(t: TestContext, profile: Json = { requiredChecks: ['unit'] }) {
    super(t)
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    writeFakeGh(gh, { missing: '404' })
    Object.assign(this.env, { LW_POLL: '0.05', LW_CI_POLL: '0', LW_GH: gh, FAKE_GH: this.fake })
    const proj = join(this.tmp, 'proj')
    this.git(['init', '-q', '-b', 'main', proj])
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', ...profile })
    this.state = this.cli(['profile', '--write'], { cwd: proj }).state
    this.env.LW_STATE = this.state
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] })
  }

  pr(n: number, mergeable: string | null, head = HEAD, base = BASE, extra: Json = {}) {
    writeJson(join(this.fake, `repos_acme_widgets_pulls_${n}.json`),
      { state: 'open', merged: false, mergeable_state: mergeable, head: { sha: head }, base: { ref: 'main', sha: base }, ...extra })
  }

  checks(head: string, names: string[]) {
    const at = (path: string) => join(this.fake, path.replace(/[/?]/g, '_') + '.json')
    writeJson(at(`repos/acme/widgets/commits/${head}/check-runs?per_page=100&page=1`),
      { check_runs: names.map((name, i) => ({ id: i + 1, name, status: 'in_progress' })) })
    writeJson(at(`repos/acme/widgets/commits/${head}/status?per_page=100`), { statuses: [] })
  }

  lane(slug: string, sets: string[]) {
    this.cli(['state', '--run', 'r', '--lane', slug, ...sets.flatMap((s) => ['--set', s])])
  }

  ready(lane = 'a', pr = 5, head = HEAD): Json {
    return this.cli(['send', '--run', 'r', '--lane', lane, '--box', 'review', '--kind', 'ready',
      '--data', JSON.stringify({ reason: 'initial', pr, head }), '--set', 'stage=review', '--set', `pr=${pr}`, '--set', `head=${head}`])
  }

  take(): Json {
    return this.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  }

  inbox(lane = 'a', box = 'impl'): Json[] {
    return this.cli(['recv', '--run', 'r', '--lane', lane, '--box', box, '--wait', '0', '--after', '0']).messages
  }

  status(): Json {
    return this.cli(['status', '--run', 'r'])
  }

  watch(): Json[] {
    return this.cli(['watch', '--run', 'r', '--wait', '0']).changes.filter((c: Json) => c.event === 'conflict' || c.event === 'no_ci')
  }
}

test('a PR that conflicts right after opening gets the message while its review is open, once per head and base', (t) => {
  const c = new PrCase(t)
  c.checks(HEAD, ['unit'])
  c.pr(5, null)
  assert.equal(c.ready().seq, 1)
  c.pr(5, 'dirty')
  c.take()
  c.take()
  assert.deepEqual(c.inbox('a', 'review').map((m) => m.kind), ['ready'], 'the review has not answered')
  let msgs = c.inbox()
  assert.deepEqual(msgs.map((m) => [m.kind, m.data.head, m.data.base]), [['conflict', HEAD, BASE]])
  assert.match(msgs[0]!.data.notes, /PR #5 conflicts with main/)
  // GitHub recomputing does not end the spell, and the same head and base is not sent again.
  c.pr(5, 'unknown')
  c.take()
  c.pr(5, 'dirty')
  c.take()
  assert.equal(c.inbox().length, 1)
  c.pr(5, 'dirty', HEAD, BASE2)
  c.take()
  msgs = c.inbox()
  assert.deepEqual(msgs.map((m) => m.data.base), [BASE, BASE2])
})

test("a sibling's merge that makes an open PR conflict tells that lane, not a finished one", (t) => {
  const c = new PrCase(t)
  for (const [slug, n] of [['a', 5], ['b', 6]] as const) {
    c.lane(slug, ['status=active', `pr=${n}`])
    c.pr(n, 'clean')
  }
  c.checks(HEAD, ['unit'])
  c.take()
  assert.deepEqual([c.inbox('a'), c.inbox('b')], [[], []])
  c.lane('a', ['status=merged'])
  c.pr(5, 'dirty')
  c.pr(6, 'dirty', HEAD, BASE2)
  c.take()
  assert.deepEqual([c.inbox('a').length, c.inbox('b').map((m) => m.kind)], [0, ['conflict']])
  // A lane left open for its owner has no agent: it is reported, not messaged.
  c.lane('b', ['status=ready'])
  c.pr(6, 'dirty', HEAD, BASE)
  c.take()
  assert.equal(c.inbox('b').length, 1)
  assert.deepEqual(Object.keys(c.status().conflicts), ['b'])
})

test('ready on a conflicting PR sends nothing and says to merge the base', (t) => {
  const c = new PrCase(t)
  c.pr(5, 'dirty')
  const r = c.ready()
  assert.deepEqual([r.held, r.seq, r.notes.length], [true, undefined, 1])
  assert.match(r.notes[0].text, /merge origin\/main.*send ready again/)
  assert.ok(r.notes[0].answer)
  assert.deepEqual(c.inbox('a', 'review'), [])
  c.take()
  assert.deepEqual(c.inbox(), [], 'the send told it already')
})

test('a PR held at its first ready is shown by status and watch', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'stage=impl'])
  c.pr(5, 'dirty')
  assert.equal(c.ready().held, true)
  assert.deepEqual(c.status().conflicts, { a: { pr: 5, head: HEAD, base: 'main' } })
  assert.deepEqual(c.watch().map((x) => [x.lane, x.event, x.pr]), [['a', 'conflict', 5]])
  assert.deepEqual(c.watch(), [])
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).stage, 'impl', 'only the PR is recorded')
})

test('a ready for a new head retires the message about the old one while GitHub still shows it', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'pr=5'])
  c.checks(NEXT, ['unit'])
  c.pr(5, 'dirty')
  c.take()
  assert.equal(c.inbox().length, 1)
  assert.deepEqual(c.ready('a', 5, NEXT), { seq: 1 })
  assert.deepEqual(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '0']).messages, [])
})

test('a reading older than a ready sent meanwhile is dropped', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'pr=5'])
  c.checks(HEAD, ['unit'])
  c.pr(5, 'clean')
  c.take()
  c.pr(5, 'dirty')
  // While gh answers with the old head, the record moves on, as a concurrent ready would move it.
  const gh = join(c.tmp, 'racing.cjs')
  const record = join(c.state, 'r', 'pr-health.json')
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require('node:fs')
const h = JSON.parse(fs.readFileSync(${JSON.stringify(record)}))
h.lanes.a.head = '${NEXT}'
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(h))
require(${JSON.stringify(c.env.LW_GH)})
`)
  chmodSync(gh, 0o755)
  c.env.LW_GH = gh
  c.take()
  assert.deepEqual(c.inbox(), [])
})

test('a clean ready is sent and retires the conflict message about the old head', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'pr=5'])
  c.checks(HEAD, ['unit'])
  c.checks(NEXT, ['unit (node 22)'])
  c.pr(5, 'dirty')
  c.take()
  assert.equal(c.inbox().length, 1)
  c.pr(5, 'clean', NEXT)
  assert.deepEqual(c.ready('a', 5, NEXT), { seq: 1 })
  assert.deepEqual(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '0']).messages, [])
  assert.equal(c.status().conflicts, undefined)
})

test('ready while GitHub cannot say yet, or still shows the old head, is sent', (t) => {
  const c = new PrCase(t)
  c.checks(HEAD, ['unit'])
  c.checks(NEXT, ['unit'])
  c.pr(5, 'unknown')
  assert.deepEqual(c.ready(), { seq: 1 })
  c.pr(5, 'dirty', HEAD)
  assert.deepEqual(c.ready('a', 5, NEXT), { seq: 2 })
  rmSync(join(c.fake, 'repos_acme_widgets_pulls_5.json'))
  assert.deepEqual(c.ready(), { seq: 3 }, 'a gh failure holds nothing')
})

test('ready warns when a required check has not started on the pushed head', (t) => {
  const c = new PrCase(t)
  c.pr(5, 'clean')
  c.checks(HEAD, ['lint'])
  const r = c.ready()
  assert.equal(r.seq, 1)
  assert.match(r.warning, /required checks have not started.*unit/)
})

test('status and watch show a conflicting PR once per spell', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'pr=5'])
  c.checks(HEAD, ['unit'])
  c.pr(5, 'dirty')
  assert.deepEqual(c.watch().map((x) => [x.lane, x.event, x.status, x.pr, x.base]), [['a', 'conflict', 'active', 5, 'main']])
  assert.deepEqual(c.status().conflicts, { a: { pr: 5, head: HEAD, base: 'main' } })
  assert.deepEqual(c.watch(), [])
  c.pr(5, 'clean')
  assert.deepEqual(c.watch(), [])
  c.pr(5, 'dirty')
  assert.deepEqual(c.watch().map((x) => x.event), ['conflict'])
})

test('status and watch show a head with no CI run after ciGraceSecs', (t) => {
  const c = new PrCase(t, { requiredChecks: ['unit'], ciGraceSecs: 0 })
  c.lane('a', ['status=active', 'pr=5'])
  c.pr(5, 'clean')
  c.checks(HEAD, [])
  assert.deepEqual(c.watch().map((x) => [x.event, x.missing]), [['no_ci', ['unit']]])
  assert.deepEqual(c.status().no_ci, { a: { pr: 5, head: HEAD, missing: ['unit'] } })
  assert.deepEqual(c.watch(), [])
  c.checks(HEAD, ['unit'])
  assert.deepEqual(c.watch(), [])
  assert.equal(c.status().no_ci, undefined)
})

test('a slow check is not reported as missing before ciGraceSecs', (t) => {
  const c = new PrCase(t)
  c.lane('a', ['status=active', 'pr=5'])
  c.pr(5, 'clean')
  c.checks(HEAD, [])
  assert.deepEqual(c.watch(), [])
  assert.equal(c.status().no_ci, undefined)
})

for (const [name, profile] of [['without requiredChecks', {}], ['without a ci gate', { requiredChecks: ['unit'], gates: [] }]] as const) {
  test(`a profile ${name} never reports missing CI`, (t) => {
    const c = new PrCase(t, { ...profile, ciGraceSecs: 0 })
    c.lane('a', ['status=active', 'pr=5'])
    c.pr(5, 'clean')
    c.checks(HEAD, [])
    assert.deepEqual(c.ready(), { seq: 1 })
    assert.deepEqual(c.watch(), [])
    assert.equal(c.status().no_ci, undefined)
  })
}

test('a local run makes no gh call', (t) => {
  const c = new PrCase(t)
  const called = join(c.tmp, 'called')
  const gh = join(c.tmp, 'record.cjs')
  writeFileSync(gh, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(called)}, '')\nprocess.exit(1)\n`)
  chmodSync(gh, 0o755)
  c.env.LW_GH = gh
  writeJson(join(c.state, 'r', 'plan.json'), { integrate: 'local', lanes: [{ slug: 'a', issues: [1] }] })
  c.lane('a', ['status=active', 'pr=5'])
  assert.deepEqual(c.ready(), { seq: 1 })
  c.take()
  c.status()
  c.watch()
  assert.equal(existsSync(called), false)
})
