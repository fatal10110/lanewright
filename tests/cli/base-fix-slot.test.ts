// The base fix lane beyond held lanes (#182): lw claim --base-fix, and "held" from lw ask/answer-wait.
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

const hold = (c: RedCase) => {
  c.checks(TIP, { unit: 'failure' })
  c.checks(HEAD, { unit: 'failure' })
  assert.equal(c.gate().state, 'base_red')
}
const baseFix = (c: RedCase, holding = 'a') =>
  c.cli(['claim', '--run', 'r', '--worker', 'w1', '--epoch', 'e1', '--holding', holding, '--base-fix', '--wait', '0'])

test('claim --base-fix: nothing on a green base; a red one grants only the fix, ignoring the held lane\'s touches', (t) => {
  const c = new RedCase(t, [{ slug: 'a', touches: ['src'] }, { slug: 'b' }, { slug: 'fix', fixesBase: true, touches: ['src/x'] }])
  assert.equal(c.claim().lane, 'a')
  assert.deepEqual(baseFix(c), { done: true, skipped: [] })
  hold(c)
  assert.equal(baseFix(c).lane, 'fix')
  // Its lost answer is offered again; a lost claim of another lane is not.
  assert.equal(baseFix(c).lane, 'fix')
  assert.equal(baseFix(c, '-').lane, 'fix')
  assert.equal(baseFix(c, 'a,fix').done, true)
})

test('claim --base-fix: the fix still waits on a running lane it overlaps', (t) => {
  const c = new RedCase(t, [{ slug: 'a' }, { slug: 'b', touches: ['src'] }, { slug: 'fix', fixesBase: true, touches: ['src/x'] }])
  assert.equal(c.claim().lane, 'a')
  assert.equal(c.claim('a', 'w2').lane, 'b')
  hold(c)
  assert.equal(baseFix(c).wait, true)
})

test('ask and answer-wait say "held" once while the base fix is unclaimed', (t) => {
  const c = new RedCase(t)
  assert.equal(c.claim().lane, 'a')
  writeJson(join(c.state, 'r', 'requests', 'taken', 'a-review-1.json'), { id: 'a-review-1', type: 'merge', from: 'a/review', question: '{}' })
  const wait = () => c.cli(['answer-wait', '--run', 'r', '--id', 'a-review-1', '--wait', '0'])
  assert.equal(wait().held, undefined, 'not held on a green base')
  hold(c)
  assert.deepEqual([wait().held, wait().held], [true, undefined])
})

test('no "held" for a worker that was launched before the plan had a base fix lane (#168)', (t) => {
  for (const [launched, held] of [[[{ slug: 'a', issues: [1] }], undefined], [[{ slug: 'a', issues: [1] }, { slug: 'fix', issues: [3], fixesBase: true }], true]] as const) {
    const c = new RedCase(t)
    const plan = join(c.state, 'r', 'plan.json')
    writeJson(plan, { lanes: launched })
    c.cli(['release-worker', '--run', 'r', '--worker', 'w1', '--epoch', 'e1'])
    assert.equal(c.claim().lane, 'a')
    writeJson(plan, { lanes: [{ slug: 'a', issues: [1] }, { slug: 'fix', issues: [3], fixesBase: true }] })
    writeJson(join(c.state, 'r', 'requests', 'taken', 'a-review-1.json'), { id: 'a-review-1', type: 'merge', from: 'a/review', question: '{}' })
    hold(c)
    assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', 'a-review-1', '--wait', '0']).held, held)
  }
})

test('answer-wait does not say "held" once the base fix is claimed', (t) => {
  const c = new RedCase(t)
  assert.equal(c.claim().lane, 'a')
  hold(c)
  assert.equal(c.claim('a').lane, 'fix')
  writeJson(join(c.state, 'r', 'requests', 'taken', 'a-review-1.json'), { id: 'a-review-1', type: 'merge', from: 'a/review', question: '{}' })
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', 'a-review-1', '--wait', '0']).held, undefined)
})

test('"held" goes by the claims of the held lane\'s epoch', (t) => {
  for (const [epoch, done, held] of [['e0', false, true], ['e0', true, true], ['e1', true, undefined]] as const) {
    const c = new RedCase(t)
    assert.equal(c.claim().lane, 'a')
    hold(c)
    writeJson(join(c.state, 'r', 'lanes', 'fix', 'state.json'), { status: 'failed', claim: { worker: 'w1', epoch, done } })
    writeJson(join(c.state, 'r', 'requests', 'taken', 'a-review-1.json'), { id: 'a-review-1', type: 'merge', from: 'a/review', question: '{}' })
    assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', 'a-review-1', '--wait', '0']).held, held, `${epoch} ${done}`)
  }
})
