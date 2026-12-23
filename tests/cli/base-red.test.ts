// A red base branch: the ci gate compares a failed check with the base's latest finished run, a
// lane that fails only on those keeps its merge request open, lw claim grants no new lane but the
// base fix, and a green base queues the held request again.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeFakeGh, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const HEAD = 'a'.repeat(40)
const TIP = 'b'.repeat(40)
const OLD = 'c'.repeat(40)

type Check = 'success' | 'failure' | 'skipped' | 'cancelled' | 'running' | null

class RedCase extends Case {
  readonly fake = join(this.tmp, 'fakegh')
  state = ''
  private ids = 0

  constructor(t: TestContext, lanes: Json[] = [{ slug: 'a' }, { slug: 'b' }, { slug: 'fix', fixesBase: true }]) {
    super(t)
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    writeFakeGh(gh, { missing: '404' })
    Object.assign(this.env, { LW_POLL: '0.05', LW_CI_POLL: '0', LW_GH: gh, FAKE_GH: this.fake })
    const proj = join(this.tmp, 'proj')
    this.git(['init', '-q', '-b', 'main', proj])
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets' })
    this.state = this.cli(['profile', '--write'], { cwd: proj }).state
    this.env.LW_STATE = this.state
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: lanes.map((l, i) => ({ issues: [i + 1], ...l })) })
    this.fakeGh('repos/acme/widgets/commits?sha=main&per_page=10', [{ sha: TIP }, { sha: OLD }])
    this.checks(OLD, { unit: 'success', lint: 'success' })
  }

  fakeGh(path: string, obj: unknown) {
    writeJson(join(this.fake, path.replace(/[/?]/g, '_') + '.json'), obj)
  }

  checks(sha: string, by: Record<string, Check>) {
    const runs = Object.entries(by).filter(([, c]) => c !== null).map(([name, c]) => (c === 'running'
      ? { id: ++this.ids, name, status: 'in_progress' }
      : { id: ++this.ids, name, status: 'completed', conclusion: c, details_url: `https://github.com/acme/widgets/actions/runs/1/job/${this.ids}` }))
    this.fakeGh(`repos/acme/widgets/commits/${sha}/check-runs?per_page=100&page=1`, { check_runs: runs })
    this.fakeGh(`repos/acme/widgets/commits/${sha}/status?per_page=100`, { statuses: [] })
  }

  gate(lane = 'a', head = HEAD): Json {
    return this.cli(['gate', '--run', 'r', '--lane', lane, '--pr', '5', '--head', head, '--gates', 'ci', '--wait', '0'])
  }

  claim(holding = '-', worker = 'w1'): Json {
    return this.cli(['claim', '--run', 'r', '--worker', worker, '--epoch', 'e1', '--holding', holding, '--wait', '0'])
  }

  status(): Json {
    return this.cli(['status', '--run', 'r'])
  }
}

test('ci gate: red on the PR only is the lane\'s own failure', (t) => {
  const c = new RedCase(t)
  c.checks(TIP, { unit: 'success' })
  c.checks(HEAD, { unit: 'failure' })
  const r = c.gate()
  assert.deepEqual([r.state, r.result.base_red], ['fail', undefined])
  assert.equal(c.status().base_red, undefined)
})

test('ci gate: red on the PR and the base is base_red; a mixed failure stays a failure', (t) => {
  const c = new RedCase(t)
  c.checks(TIP, { unit: 'failure', lint: 'success' })
  c.checks(HEAD, { unit: 'failure', lint: 'success' })
  let r = c.gate()
  assert.deepEqual([r.state, r.result.base_red, r.result.base], ['base_red', ['unit'], { branch: 'main', sha: TIP }])
  assert.deepEqual(c.status().base_red, { base: 'main', commit: TIP, checks: ['unit'], waiting: ['a'] })
  c.checks(HEAD, { unit: 'failure', lint: 'failure' })
  r = c.gate('b')
  assert.deepEqual([r.state, r.result.base_red], ['fail', ['unit']])
  assert.deepEqual(c.status().base_red.waiting, ['a'])
  // The base fix lane never waits: its failures are its own.
  r = c.gate('fix')
  assert.deepEqual([r.state, r.result.base_red], ['fail', undefined])
})

test('ci gate: a base run still going, skipped or cancelled is looked past; no base run is not red', (t) => {
  const c = new RedCase(t)
  c.checks(HEAD, { unit: 'failure' })
  for (const tip of ['running', 'skipped', 'cancelled', null] as const) {
    c.checks(TIP, { unit: tip })
    c.checks(OLD, { unit: 'failure' })
    assert.deepEqual([c.gate().state, c.status().base_red.commit], ['base_red', OLD], String(tip))
  }
  c.checks(TIP, {})
  c.checks(OLD, {})
  const r = c.gate()
  assert.deepEqual([r.state, r.result.base_red], ['fail', undefined])
})

test('claim: a red base grants no new lane but the base fix, which ignores the waiting lanes\' touches', (t) => {
  const c = new RedCase(t, [{ slug: 'a', touches: ['src'] }, { slug: 'b' }, { slug: 'fix', fixesBase: true, touches: ['src/x'] }])
  assert.equal(c.claim().lane, 'a')
  c.checks(TIP, { unit: 'failure' })
  c.checks(HEAD, { unit: 'failure' })
  assert.equal(c.gate().state, 'base_red')
  assert.equal(c.claim('a').lane, 'fix')
  assert.equal(c.claim('a,fix').wait, true)
  c.checks(TIP, { unit: 'success' })
  assert.equal(c.claim('a,fix').lane, 'b')
  assert.equal(c.status().base_red, undefined)
})

test('a held merge request is served again once the base is green', (t) => {
  const c = new RedCase(t)
  const take = (...extra: string[]) => c.cli(['take', '--run', 'r', '--broker', 'merge', '--epoch', 'e1', '--wait', '0', ...extra])
  take('--requeue')
  const { id } = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', `{"pr":5,"head":"${HEAD}"}`, '--nowait'])
  assert.deepEqual(take('--ack', '-').events.map((e: Json) => e.id), [id])
  c.checks(TIP, { unit: 'failure' })
  c.checks(HEAD, { unit: 'failure' })
  assert.equal(c.gate().state, 'base_red')
  assert.deepEqual(take('--ack', id).events, [])
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', id, '--wait', '0']).pending, true)
  // A relaunched broker serves it again, and it is held again.
  assert.deepEqual(take('--requeue').events.map((e: Json) => e.id), [id])
  c.checks(TIP, { unit: 'success' })
  assert.deepEqual(take('--ack', id).events.map((e: Json) => e.id), [id])
  assert.equal(c.status().base_red, undefined)
  // The same head still shows the runs from the red spell: rerun them, once.
  let r = c.gate()
  assert.deepEqual([r.state, r.result.stale_base], ['fail', ['unit']])
  assert.equal(c.gate().result.stale_base, undefined)
})

test('a merge request left unanswered by a lane that does not wait is answered retry', (t) => {
  const c = new RedCase(t)
  const take = (...extra: string[]) => c.cli(['take', '--run', 'r', '--broker', 'merge', '--epoch', 'e1', '--wait', '0', ...extra])
  take('--requeue')
  const { id } = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', `{"pr":5,"head":"${HEAD}"}`, '--nowait'])
  take('--ack', '-')
  // A mixed failure: the merge agent answered base_red anyway.
  c.checks(TIP, { unit: 'failure', lint: 'success' })
  c.checks(HEAD, { unit: 'failure', lint: 'failure' })
  assert.equal(c.gate().state, 'fail')
  assert.deepEqual(take('--ack', id).events, [])
  const answer = JSON.parse(c.cli(['answer-wait', '--run', 'r', '--id', id, '--wait', '0']).answer)
  assert.deepEqual([answer.status, answer.notes], ['retry', 'merge agent did not answer'])
})

test('a commit status that waited is not asked to be rerun', (t) => {
  const c = new RedCase(t)
  const status = (sha: string, state: string) => {
    c.checks(sha, {})
    c.fakeGh(`repos/acme/widgets/commits/${sha}/status?per_page=100`, { statuses: [{ context: 'ext', state }] })
  }
  status(TIP, 'failure')
  status(HEAD, 'failure')
  assert.equal(c.gate().state, 'base_red')
  status(TIP, 'success')
  const r = c.gate()
  assert.deepEqual([r.state, r.result.stale_base], ['fail', undefined])
})

test('the base stays red while its newest run is still going', (t) => {
  const c = new RedCase(t, [{ slug: 'a' }, { slug: 'b' }])
  c.checks(TIP, { unit: 'failure' })
  c.checks(HEAD, { unit: 'failure' })
  c.gate()
  c.checks(TIP, { unit: 'running' })
  c.checks(OLD, { unit: null })
  assert.equal(c.claim().wait, true)
})

test('watch reports a red base once', (t) => {
  const c = new RedCase(t)
  c.checks(TIP, { unit: 'failure' })
  c.checks(HEAD, { unit: 'failure' })
  c.gate()
  const watch = () => c.cli(['watch', '--run', 'r', '--wait', '0']).changes.filter((x: Json) => x.event === 'base_red')
  assert.deepEqual(watch(), [{ event: 'base_red', base: 'main', commit: TIP, checks: ['unit'], waiting: ['a'] }])
  c.gate('b')
  assert.deepEqual(watch(), [])
})

test('validate: fixesBase must be a boolean', (t) => {
  const c = new RedCase(t)
  const p = join(c.tmp, 'bad.json')
  writeJson(p, { lanes: [{ slug: 'a', issues: [1], fixesBase: 'yes' }] })
  assert.ok(c.cli(['validate', p], { check: false }).errors.includes('a: fixesBase must be true or false'))
})
