// An unmerged lane with a PR keeps holding its touches (#51), and the paths a lane changed count as
// touched (#53): lw claim, lw status and lw touched.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
    this.noGh()
  }

  plan(lanes: unknown[], run = 'r') {
    mkdirSync(join(this.state, run), { recursive: true })
    writeJson(join(this.state, run, 'plan.json'), { lanes })
  }

  claim(worker = 'w1', ...extra: string[]): Json {
    return this.claimIn('r', worker, ...extra)
  }

  claimIn(run: string, worker = 'w1', ...extra: string[]): Json {
    return this.cli(['claim', '--run', run, '--worker', worker, '--wait', '0', ...extra])
  }

  /** Write a lane's state as the other commands leave it. */
  put(slug: string, st: Record<string, unknown>, run = 'r') {
    mkdirSync(join(this.state, run, 'lanes', slug), { recursive: true })
    writeJson(join(this.state, run, 'lanes', slug, 'state.json'), { lane: slug, ...st })
  }

  st(slug: string): Json {
    return this.cli(['state', '--run', 'r', '--lane', slug])
  }
}

test('a ready lane with an open PR holds its touches: the overlapping lane waits, then runs once it merged', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['src/a/x.ts'] }), lane('d', { touches: ['docs'] })])
  // a ran in an earlier epoch and ended ready (gate landing): its PR is open, not merged.
  c.put('a', { status: 'ready', pr: 7, head: 'abc1234', claim: { worker: 'w9', epoch: '0', done: true } })
  assert.equal(c.claim('w1').lane, 'd', 'd does not overlap a')
  assert.deepEqual(c.claim('w2'), { wait: true }, 'b waits on a while d runs')
  const r = c.claim('w1', '--done', 'd=merged')
  assert.deepEqual(r, { done: true, skipped: [], waiting_owner: [], waiting_on: ['b waits on a: touches src/a/x.ts ~ src/a'] },
    'nothing runs: the epoch ends with b reported as waiting on a')
  assert.equal(c.st('b').status, undefined, 'b stays pending, never skipped')
  assert.deepEqual(c.cli(['status', '--run', 'r']).waits_on, { b: 'a: touches src/a/x.ts ~ src/a' })
  // The next epoch retries a: a goes first, b waits for it, then runs once it merged.
  assert.equal(c.claim('w1', '--epoch', '1', '--retry', 'a').lane, 'a')
  assert.deepEqual(c.claim('w2', '--epoch', '1', '--retry', 'a'), { wait: true })
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=merged'])
  assert.equal(c.claim('w1', '--epoch', '1', '--retry', 'a', '--done', 'a=merged').lane, 'b')
  assert.equal(c.st('b').waits_on, null, 'a claimed lane no longer waits')
  assert.equal(c.cli(['status', '--run', 'r']).waits_on, undefined)
})

test('a lane without a PR or head holds nothing once it ended', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['src/a'] })])
  c.put('a', { status: 'failed', claim: { worker: 'w9', epoch: '0', done: true } })
  assert.equal(c.claim('w1').lane, 'b')
})

test('two lanes holding overlapping PRs, both retried: the earlier one in the plan goes first', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { hot: ['cfg'] }), lane('b', { hot: ['cfg'] })])
  c.put('a', { status: 'merge_blocked', pr: 7 })
  c.put('b', { status: 'merge_blocked', pr: 8 })
  assert.equal(c.claim('w1', '--retry', 'a,b').lane, 'a')
  assert.deepEqual(c.claim('w2', '--retry', 'a,b'), { wait: true }, 'b waits for the running a')
})

test('recorded touched paths count as touches: a running lane that strayed blocks a lane declaring them', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['docs/guide.md'] })])
  c.put('a', { touched: ['src/a/main.ts', 'docs/guide.md'] })
  assert.equal(c.claim('w1').lane, 'a')
  assert.deepEqual(c.claim('w2'), { wait: true }, 'b waits: a changed docs/guide.md')
  const s = c.cli(['status', '--run', 'r'])
  assert.deepEqual(s.outside_touches, { a: ['docs/guide.md'] })
  assert.deepEqual(s.waits_on, { b: 'a: touches docs/guide.md ~ docs/guide.md' })
})

test('lw touched records the paths a head changed since it left the base', (t) => {
  const c = new HoldCase(t)
  const origin = join(c.tmp, 'origin.git')
  c.git(['init', '-q', '--bare', '-b', 'main', origin])
  const proj = join(c.tmp, 'proj')
  c.git(['clone', '-q', origin, proj])
  writeFileSync(join(proj, 'base.txt'), 'base\n')
  c.git(['add', '.'], proj)
  c.git(['commit', '-q', '-m', 'init'], proj)
  c.git(['push', '-q', 'origin', 'HEAD:main'], proj)
  writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  c.env.LW_STATE = prof.state
  mkdirSync(join(prof.state, 'r'), { recursive: true })
  writeJson(join(prof.state, 'r', 'plan.json'), { lanes: [lane('a', { touches: ['src'] })] })
  // The lane branch changes a declared and an undeclared path; main moves on and is merged in.
  c.git(['checkout', '-q', '-b', 'lanes/a'], proj)
  mkdirSync(join(proj, 'src'))
  writeFileSync(join(proj, 'src', 'x.ts'), 'x\n')
  writeFileSync(join(proj, 'README.md'), 'readme\n')
  c.git(['add', 'src', 'README.md'], proj)
  c.git(['commit', '-q', '-m', 'lane'], proj)
  c.git(['checkout', '-q', 'main'], proj)
  writeFileSync(join(proj, 'main.txt'), 'main\n')
  c.git(['add', 'main.txt'], proj)
  c.git(['commit', '-q', '-m', 'main moves'], proj)
  c.git(['push', '-q', 'origin', 'main'], proj)
  c.git(['checkout', '-q', 'lanes/a'], proj)
  c.git(['merge', '-q', '--no-edit', 'main'], proj)
  const head = c.git(['rev-parse', 'HEAD'], proj)
  const r = c.cli(['touched', '--run', 'r', '--lane', 'a', '--head', head])
  assert.deepEqual(r, { lane: 'a', head, touched: ['README.md', 'src/x.ts'], outside_touches: ['README.md'] })
  const st = readJson(join(prof.state, 'r', 'lanes', 'a', 'state.json'))
  assert.deepEqual([st.touched, st.touched_head], [['README.md', 'src/x.ts'], head])
  assert.equal(c.raw(['touched', '--run', 'r', '--lane', 'a', '--head', 'HEAD']).status, 1, '--head must be a sha')
})

test('a lane whose dep waits on an overlap waits with it: the epoch ends done, both stay pending', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['src/a'] }), lane('c', { deps: ['b'] }), lane('e', { deps: ['c'] })])
  c.put('a', { status: 'ready', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } })
  assert.deepEqual(c.claim('w1'), {
    done: true, skipped: [], waiting_owner: [],
    waiting_on: ['b waits on a: touches src/a ~ src/a', 'c waits on b (dep)', 'e waits on c (dep)'],
  }, 'nothing runs: the chain waits for a later epoch instead of claiming forever')
  assert.equal(c.st('b').status, undefined, 'b stays pending, never skipped')
  assert.equal(c.st('c').status, undefined, 'c stays pending, never skipped')
})

test('a lane pending on a dep that does not wait on an overlap still makes the worker wait', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['src/a'] }), lane('d'), lane('c', { deps: ['b', 'd'] })])
  c.put('a', { status: 'ready', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } })
  assert.equal(c.claim('w1').lane, 'd')
  assert.deepEqual(c.claim('w2'), { wait: true }, 'd runs: c waits for it')
})

test('a never-claimed lane that waits on an overlap has no status line and starts fresh', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { touches: ['src/a'] })])
  c.put('a', { status: 'ready', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } })
  c.claim('w1')
  const s = c.cli(['status', '--run', 'r'])
  assert.deepEqual(s.lines, ['a|ready||7|'], 'b is not shown as an active lane')
  assert.deepEqual(s.waits_on, { b: 'a: touches src/a ~ src/a' })
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=merged'])
  const r = c.claim('w1', '--epoch', '1')
  assert.equal(r.lane, 'b')
  assert.equal(r.prev_line, '', 'b has no previous state to resume')
})

test('outside_touches is reported only for a lane that declares touches', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('n')])
  c.put('a', { status: 'active', touched: ['src/a/x.ts', 'README.md'], claim: { worker: 'w1', epoch: '1' } })
  c.put('n', { status: 'active', touched: ['README.md'], claim: { worker: 'w2', epoch: '1' } })
  assert.deepEqual(c.cli(['status', '--run', 'r']).outside_touches, { a: ['README.md'] })
})

// #136: a lane that ended stopped in this epoch (its review agent found no merge broker) is resumed
// only by a relaunch: a lane behind it waits for a later epoch, and the worker finishes.
test('a lane behind a dep that ended stopped in this epoch waits: the claim ends done, the dep is resumed in the next epoch', (t) => {
  const c = new HoldCase(t)
  c.plan([lane('a'), lane('b', { deps: ['a'] }), lane('c', { deps: ['b'] })])
  c.put('a', { status: 'stopped', stage: 'merge', pr: 7, notes: 'merge broker not running', claim: { worker: 'w1', epoch: '1', done: true } })
  assert.deepEqual(c.claim('w1', '--epoch', '1'), { done: true, skipped: [], waiting_owner: [], waiting_on: ['b waits on a (dep)', 'c waits on b (dep)'] },
    'b and c are neither skipped nor claimed forever')
  assert.equal(c.st('b').status, undefined, 'b stays pending')
  assert.equal(c.claim('w1', '--epoch', '2').lane, 'a', 'a relaunch resumes the stopped lane')
})

/** Run `old` with lane `a` claimed (so under way) and run `r` with lane `b` on the same files. */
function twoRuns(t: TestContext): HoldCase {
  const c = new HoldCase(t)
  c.plan([lane('a', { touches: ['src/a'] })], 'old')
  c.plan([lane('b', { touches: ['src/a/x.ts'] })])
  assert.equal(c.claimIn('old').lane, 'a')
  return c
}

test('a lane overlapping the running lane of another run waits, and is granted once that lane landed', (t) => {
  const c = twoRuns(t)
  assert.deepEqual(c.claim(), { wait: true }, 'not done: the worker stays while the other lane runs')
  assert.deepEqual(c.cli(['status', '--run', 'r']).waits_on, { b: 'old/a: touches src/a/x.ts ~ src/a' })
  c.cli(['state', '--run', 'old', '--lane', 'a', '--set', 'status=merged'])
  assert.equal(c.cli(['status', '--run', 'r']).waits_on, undefined, 'a landed holder is no longer reported')
  assert.equal(c.claim().lane, 'b')
})

test('the block works both ways, and a lane that overlaps nothing is granted', (t) => {
  const c = twoRuns(t)
  c.plan([lane('b', { touches: ['src/a'] }), lane('d', { touches: ['docs'] })])
  assert.equal(c.claim().lane, 'd')
  c.plan([lane('a', { touches: ['src/a'] }), lane('e', { touches: ['docs'] })], 'old')
  assert.deepEqual(c.claimIn('old', 'w2'), { wait: true })
  assert.deepEqual(c.cli(['status', '--run', 'old']).waits_on, { e: 'r/d: touches docs ~ docs' })
})

test("another run's unlanded PR holds while that run is under way, and this epoch ends on it", (t) => {
  const c = twoRuns(t)
  c.plan([lane('a', { touches: ['docs'] }), lane('p', { touches: ['src/a'] })], 'old')
  c.put('p', { status: 'ready', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } }, 'old')
  assert.deepEqual(c.claim(), { done: true, skipped: [], waiting_owner: [], waiting_on: ['b waits on old/p: touches src/a/x.ts ~ src/a'] })
})

test('a run with a STOP or nothing under way holds nothing', (t) => {
  const c = twoRuns(t)
  writeFileSync(join(c.state, 'old', 'STOP'), '')
  assert.equal(c.claim().lane, 'b', 'stopped')

  const d = new HoldCase(t)
  d.plan([lane('a', { touches: ['src/a'] })], 'old')
  d.put('a', { status: 'merge_blocked', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } }, 'old')
  d.plan([lane('b', { touches: ['src/a'] })])
  assert.equal(d.claim().lane, 'b', 'ended')
})

test("a base fix does not wait on another run's lane that waits for the green base", (t) => {
  const c = twoRuns(t)
  c.plan([lane('b', { touches: ['src/a'], fixesBase: true })])
  writeJson(join(c.state, 'old', 'base-red.json'), { since: 1, base: 'main', sha: 'abc', checks: ['ci'], waiting: ['a'], checked_at: 1 })
  assert.equal(c.claim().lane, 'b')
})

// Two holders of different runs have no plan order: waiting on each other would stall both.
test("a lane holding its own PR does not wait on another run's holder that is not running", (t) => {
  const c = twoRuns(t)
  c.plan([lane('a', { touches: ['docs'] }), lane('p', { touches: ['src/a'] })], 'old')
  c.put('p', { status: 'ready', pr: 7, claim: { worker: 'w9', epoch: '0', done: true } }, 'old')
  c.put('b', { status: 'stopped', pr: 9, claim: { worker: 'w9', epoch: '0', done: true } })
  assert.equal(c.claim('w1', '--epoch', '1').lane, 'b')
})

test("a dep of a lane that waits on another run's running lane keeps the worker waiting", (t) => {
  const c = twoRuns(t)
  c.plan([lane('b', { touches: ['src/a'] }), lane('n', { deps: ['b'] })])
  assert.deepEqual(c.claim(), { wait: true })
})

test("lw watch reports a wait on another run's lane, and none once that lane landed", (t) => {
  const c = twoRuns(t)
  c.claim()
  const watch = () => c.cli(['watch', '--run', 'r', '--wait', '0']).changes ?? []
  assert.deepEqual(watch(), [{ lane: 'b', event: 'waiting', status: 'pending', waits_on: 'old/a: touches src/a/x.ts ~ src/a' }])
  c.cli(['state', '--run', 'old', '--lane', 'a', '--set', 'status=merged'])
  // Without the cursor, so that a wait that still counted would be reported again.
  rmSync(join(c.state, 'r', 'watch.json'))
  assert.deepEqual(watch(), [])
})
