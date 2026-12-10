// Gates, owner approval, integration bases and local mode, run against a local bare origin and
// a fake gh.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { alive, Case, GIT_ENV, killAll, procsRunning, read, readJson, sleep, writeFakeGh, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

class GateCase extends Case {
  readonly fake: string
  proj = ''
  prof: Json = null

  constructor(t: TestContext) {
    super(t)
    this.fake = join(this.tmp, 'fakegh')
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    // Answers from JSON files in $FAKE_GH, and refuses GraphQL like some environments do.
    writeFakeGh(gh, { refusal: 'HTTP 403: GitHub GraphQL is not available', missing: '404' })
    Object.assign(this.env, { LW_POLL: '0.05', LW_CI_POLL: '0.05', LW_GH: gh, FAKE_GH: this.fake, ...GIT_ENV })
  }

  override git(args: string[], cwd?: string): string {
    return super.git(args, cwd, this.env)
  }

  project(profile: Record<string, unknown>): Json {
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    const proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, proj])
    writeFileSync(join(proj, 'a.txt'), 'one\ntwo\nthree\n')
    this.git(['add', 'a.txt'], proj)
    this.git(['commit', '-q', '-m', 'init'], proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], proj)
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', ...profile })
    const prof = this.cli(['profile', '--write'], { cwd: proj })
    this.env.LW_STATE = prof.state
    this.proj = proj
    this.prof = prof
    return prof
  }

  fakeGh(path: string, obj: unknown) {
    writeJson(join(this.fake, path.replace(/[/?]/g, '_') + '.json'), obj)
  }

  commitIn(wt: string, name: string, text: string, msg: string): string {
    writeFileSync(join(wt, name), text)
    this.git(['add', name], wt)
    this.git(['commit', '-q', '-m', msg], wt)
    return this.git(['rev-parse', 'HEAD'], wt)
  }

  gate(...args: string[]): Json {
    return this.cli(['gate', '--run', 'r', '--lane', 'a', ...args])
  }

  get gatesDir(): string {
    return join(this.prof.state, 'r', 'lanes', 'a', 'gates')
  }

  /** Kill the given command's processes under this test's dir after the test. */
  reap(cmdline: string) {
    this.addCleanup(() => killAll(procsRunning(cmdline, this.tmp)))
  }
}

// ---- profile ----------------------------------------------------------------

test('profile gate defaults and errors', (t) => {
  const c = new GateCase(t)
  const prof = c.project({})
  assert.deepEqual([prof.integrate, 'gates' in prof], ['squash', false], 'unset gates: each run gets its mode\'s default')
  writeJson(join(c.proj, '.lanewright', 'profile.json'), {
    repo: 'acme/widgets', integrate: 'local',
    gates: ['ci', { kind: 'local' }, { kind: 'nope', name: 'x' }, { kind: 'local', name: 'x', run: 'true' }],
  })
  const r = c.cli(['profile'], { cwd: c.proj, check: false })
  assert.deepEqual(r.errors, [
    "gate 'ci': ci gates need GitHub PRs; local mode has none",
    "gate 'local': a local gate needs a run command",
    "gate 'x': kind must be one of ci, threads, local, owner-approval",
    "gate 'x': needs a unique simple name"])
  writeJson(join(c.proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', integrate: 'local' })
  assert.ok(!('gates' in c.cli(['profile'], { cwd: c.proj })))
})

test('validate modes', (t) => {
  const c = new GateCase(t)
  c.project({ gates: ['ci'] })
  const plan = {
    tracks: ['A'], integrate: 'pr-only', waves: [{ lanes: [
      { slug: 'a', track: 'A', issues: [1] },
      { slug: 'b', track: 'A', issues: [2], deps: ['a'], gates: ['verify'] }] }],
  }
  const p = join(c.tmp, 'plan.json')
  writeJson(p, plan)
  let errs: string[] = c.cli(['validate', p], { check: false }).errors
  assert.ok(errs.some((e) => e.startsWith('b: pr-only runs merge nothing')), JSON.stringify(errs))
  assert.ok(errs.includes("b: unknown gate 'verify'"), JSON.stringify(errs))
  writeJson(p, { ...plan, integrate: 'yolo', base: 'bad base' })
  errs = c.cli(['validate', p], { check: false }).errors
  assert.ok(errs.includes('integrate must be one of squash, pr-only, local'), JSON.stringify(errs))
  assert.ok(errs.includes("bad base 'bad base'"), JSON.stringify(errs))
})

// ---- ci and threads ---------------------------------------------------------

test('ci gate', (t) => {
  const c = new GateCase(t)
  c.project({ requiredChecks: ['test'] })
  const head = 'a'.repeat(40)
  const runs = `repos/acme/widgets/commits/${head}/check-runs?per_page=100&page=1`
  const ci = () => c.gate('--pr', '5', '--head', head, '--gates', 'ci', '--wait', '0')
  c.fakeGh(`repos/acme/widgets/commits/${head}/status?per_page=100`, { statuses: [] })
  c.fakeGh(runs, { check_runs: [{ id: 1, name: 'test (linux)', status: 'in_progress' }] })
  let r = ci()
  assert.equal(r.state, 'pending')
  c.fakeGh(runs, { check_runs: [{ id: 1, name: 'test (linux)', status: 'completed', conclusion: 'success' }] })
  assert.equal(ci().state, 'pass')
  c.fakeGh(runs, { check_runs: [{ id: 2, name: 'lint', status: 'completed', conclusion: 'success' }] })
  r = ci()
  assert.deepEqual([r.state, r.gates[0].missing], ['pending', ['test']])
  c.fakeGh(runs, { check_runs: [{ id: 3, name: 'test', status: 'completed', conclusion: 'failure',
    details_url: 'https://github.com/acme/widgets/actions/runs/11/job/22' }] })
  r = ci()
  assert.deepEqual([r.state, r.gate, r.result.failed[0].run_id], ['fail', 'ci', '11'])
})

/** A ci gate case whose head has no check run and no status yet; `seen(n)` backdates when the gate first saw it. */
function noCi(t: TestContext, profile: Record<string, unknown>) {
  const c = new GateCase(t)
  c.project(profile)
  const head = 'b'.repeat(40)
  const runs = `repos/acme/widgets/commits/${head}/check-runs?per_page=100&page=1`
  c.fakeGh(`repos/acme/widgets/commits/${head}/status?per_page=100`, { statuses: [] })
  c.fakeGh(runs, { check_runs: [] })
  return {
    c, runs,
    ci: () => c.gate('--pr', '5', '--head', head, '--gates', 'ci', '--wait', '0'),
    seen: (secsAgo: number) => writeJson(join(c.gatesDir, `ci-${head.slice(0, 12)}.seen`), { head, first_seen: Date.now() / 1000 - secsAgo }),
  }
}

test('ci gate: no check ever starts, no requiredChecks: pending in the grace period, then pass', (t) => {
  const { c, ci, seen } = noCi(t, {}) // the default grace is 300 s
  let r = ci()
  assert.deepEqual([r.state, r.gates[0].missing], ['pending', ['(no check runs yet)']])
  assert.ok(r.gates[0].grace_left_secs > 0 && r.gates[0].grace_left_secs <= 300, JSON.stringify(r))
  assert.ok(existsSync(join(c.gatesDir, `ci-${'b'.repeat(12)}.seen`)), 'the first sighting is kept for the next call')
  assert.equal(ci().state, 'pending')
  seen(299)
  assert.equal(ci().state, 'pending')
  seen(301)
  r = ci()
  assert.deepEqual([r.state, r.gates[0].passed], ['pass', 0])
  assert.match(r.gates[0].notes, /no CI started/)
})

test('ci gate: no check ever starts, requiredChecks set: pending in the grace period, then a clear fail', (t) => {
  const { ci, seen } = noCi(t, { requiredChecks: ['test'], ciGraceSecs: 60 })
  assert.equal(ci().state, 'pending')
  seen(59)
  assert.equal(ci().state, 'pending')
  seen(61)
  const r = ci()
  assert.deepEqual([r.state, r.gate, r.result.missing], ['fail', 'ci', ['test']])
  assert.match(r.result.notes, /^no CI started: .*60s.*required: test/)
  assert.equal(ci().state, 'fail', 'asking again keeps failing while nothing started')
})

test('ci gate: a check that appears late is still waited for, also after the grace period', (t) => {
  const { c, runs, ci, seen } = noCi(t, { requiredChecks: ['test'], ciGraceSecs: 60 })
  assert.equal(ci().state, 'pending')
  c.fakeGh(runs, { check_runs: [{ id: 1, name: 'test (linux)', status: 'queued' }] })
  seen(30)
  assert.equal(ci().state, 'pending')
  seen(10_000) // a started check is never cut short by the grace period
  assert.equal(ci().state, 'pending')
  c.fakeGh(runs, { check_runs: [{ id: 1, name: 'test (linux)', status: 'completed', conclusion: 'success' }] })
  assert.equal(ci().state, 'pass')
  // a different required check missing while other runs exist stays pending (the grace period is only for "nothing started")
  c.fakeGh(runs, { check_runs: [{ id: 2, name: 'lint', status: 'completed', conclusion: 'success' }] })
  assert.equal(ci().state, 'pending')
})

test('ci gate: a late run after the failure ends the failure', (t) => {
  const { c, runs, ci, seen } = noCi(t, { requiredChecks: ['test'], ciGraceSecs: 60 })
  ci()
  seen(61)
  assert.equal(ci().state, 'fail')
  c.fakeGh(runs, { check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }] })
  assert.equal(ci().state, 'pass')
})

test('ci gate: ciGraceSecs 0 decides at once; the grace period is kept per head', (t) => {
  const { c, ci } = noCi(t, { ciGraceSecs: 0 })
  assert.equal(ci().state, 'pass')
  const other = 'c'.repeat(40)
  c.fakeGh(`repos/acme/widgets/commits/${other}/check-runs?per_page=100&page=1`, { check_runs: [] })
  c.fakeGh(`repos/acme/widgets/commits/${other}/status?per_page=100`, { statuses: [] })
  assert.equal(c.gate('--pr', '5', '--head', other, '--gates', 'ci', '--wait', '0').state, 'pass')
  assert.deepEqual(readdirSync(c.gatesDir).sort(), [`ci-${'b'.repeat(12)}.seen`, `ci-${'c'.repeat(12)}.seen`])
})

test('profile ciGraceSecs is a number of seconds, 0 or more', (t) => {
  const c = new GateCase(t)
  c.project({})
  const msg = 'ciGraceSecs must be a number of seconds, 0 or more (0: no grace period)'
  for (const v of [-1, '300', true]) {
    writeJson(join(c.proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', ciGraceSecs: v })
    assert.deepEqual(c.cli(['profile'], { cwd: c.proj, check: false }).errors, [msg], String(v))
  }
  for (const v of [0, 0.5, 300]) {
    writeJson(join(c.proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', ciGraceSecs: v })
    assert.ok(!('errors' in c.cli(['profile'], { cwd: c.proj, check: false })), String(v))
  }
})

test('threads gate falls back to rest when graphql is refused', (t) => {
  const c = new GateCase(t)
  c.project({ gates: ['ci', 'threads'] })
  const threads = 'repos/acme/widgets/pulls/5/ccr/review_threads'
  c.fakeGh(threads, [{ id: 'T1', isResolved: true }, { id: 'T2', isResolved: false, path: 'a.go', line: 3 }])
  const r = c.gate('--pr', '5', '--head', 'b'.repeat(40), '--gates', 'threads', '--wait', '0')
  assert.deepEqual([r.state, r.gate, r.result.threads.map((x: Json) => x.id)], ['fail', 'threads', ['T2']])
  c.fakeGh(threads, [])
  assert.equal(c.gate('--pr', '5', '--head', 'b'.repeat(40), '--gates', 'threads', '--wait', '0').state, 'pass')
})

test('gates need a pr and known names', (t) => {
  const c = new GateCase(t)
  c.project({})
  let r = c.raw(['gate', '--run', 'r', '--lane', 'a', '--head', 'c'.repeat(40), '--gates', 'ci'])
  assert.ok(r.stderr.includes('--pr is required'), r.stderr)
  r = c.raw(['gate', '--run', 'r', '--lane', 'a', '--pr', '1', '--head', 'c'.repeat(40), '--gates', 'zz'])
  assert.ok(r.stderr.includes("unknown gate 'zz'"), r.stderr)
})

// ---- local gates ------------------------------------------------------------

test('local gate runs once per head in its own worktree', (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', setup: 'echo set > .setup',
    run: 'test -f .setup && grep -q two a.txt && echo ran >> ../verify-runs' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const head = c.commitIn(wt, 'b.txt', 'x\n', 'b')
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  let r = c.gate('--head', head, '--gates', 'verify', '--wait', '10')
  assert.equal(r.state, 'pass', JSON.stringify(r))
  assert.ok(existsSync(join(c.prof.worktrees, 'gate-a', 'b.txt')), 'ran on the head')
  r = c.gate('--head', head, '--gates', 'verify', '--wait', '10')
  assert.equal(r.state, 'pass')
  assert.equal(read(join(c.prof.worktrees, 'verify-runs')), 'ran\n', 'a finished head is never rerun')
  writeFileSync(join(wt, 'a.txt'), 'one\n')
  c.git(['commit', '-q', '-am', 'drop two'], wt)
  const head2 = c.git(['rev-parse', 'HEAD'], wt)
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  r = c.gate('--head', head2, '--gates', 'verify', '--wait', '10')
  assert.deepEqual([r.state, r.gate], ['fail', 'verify'], JSON.stringify(r))
  assert.ok(read(r.result.file).includes('exit 1'))
})

test('local gate reports pending while running', (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'slow', run: 'sleep 2' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const head = c.git(['rev-parse', 'HEAD'], wt)
  let r = c.gate('--head', head, '--gates', 'slow', '--wait', '0')
  assert.deepEqual([r.state, r.gates[0].started], ['pending', 'slow'])
  r = c.gate('--head', head, '--gates', 'slow', '--wait', '0')
  assert.deepEqual([r.state, r.gates[0].running], ['pending', 'slow'])
  assert.equal(c.gate('--head', head, '--gates', 'slow', '--wait', '10').state, 'pass')
})

// ---- owner approval ---------------------------------------------------------

test('owner approval gate', (t) => {
  const c = new GateCase(t)
  c.project({ gates: ['ci', { kind: 'owner-approval', name: 'owner' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const head = c.commitIn(wt, 'b.txt', 'x\n', 'b')
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  let r = c.gate('--pr', '7', '--head', head, '--gates', 'owner', '--wait', '0')
  assert.equal(r.state, 'awaiting_owner')
  const bad = c.raw(['owner-approve', '--run', 'r', '--lane', 'a', '--pr', '7', '--head', 'abc'])
  assert.notEqual(bad.status, 0)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const ap = c.cli(['owner-approve', '--run', 'r', '--lane', 'a', '--pr', '7', '--head', head])
  assert.deepEqual([ap.approved, ap.merger_alive], [true, true])
  const got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  assert.deepEqual([got.events[0].from, JSON.parse(got.events[0].question)], ['a/owner', { pr: 7, head }])
  assert.equal(c.gate('--pr', '7', '--head', head, '--gates', 'owner', '--wait', '0').state, 'pass')
  assert.equal(c.gate('--pr', '8', '--head', head, '--gates', 'owner', '--wait', '0').state, 'awaiting_owner', 'another PR is not approved')
  // A push the owner has not seen needs a new approval ...
  const head2 = c.commitIn(wt, 'c.txt', 'y\n', 'more')
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  r = c.gate('--pr', '7', '--head', head2, '--gates', 'owner', '--wait', '0')
  assert.equal(r.state, 'awaiting_owner')
  // ... but a clean branch update GitHub made keeps the approval.
  c.git(['reset', '-q', '--hard', head], wt)
  const mainWt = join(c.tmp, 'mainwt')
  c.git(['clone', '-q', join(c.tmp, 'origin.git'), mainWt])
  c.commitIn(mainWt, 'm.txt', 'm\n', 'main moves')
  c.git(['push', '-q', 'origin', 'HEAD:main'], mainWt)
  c.git(['fetch', '-q', 'origin'], wt)
  const m = spawnSync('git', ['merge', '-q', '--no-ff', 'origin/main', '-m', "Merge branch 'main' into wf/a"],
    { cwd: wt, env: { ...c.env, GIT_COMMITTER_NAME: 'GitHub' } as NodeJS.ProcessEnv, encoding: 'utf8' })
  assert.equal(m.status, 0, m.stderr)
  const upd = c.git(['rev-parse', 'HEAD'], wt)
  c.git(['push', '-q', '-f', 'origin', 'wf/a'], wt)
  r = c.gate('--pr', '7', '--head', upd, '--gates', 'owner', '--wait', '0')
  assert.deepEqual([r.state, r.gates[0].branch_update], ['pass', true], JSON.stringify(r))
})

// ---- integration branch and local mode --------------------------------------

test('ensure base creates the integration branch', (t) => {
  const c = new GateCase(t)
  c.project({})
  const run = join(c.prof.state, 'r')
  mkdirSync(run, { recursive: true })
  writeJson(join(run, 'plan.json'), { base: 'feat/big' })
  const r = c.cli(['ensure-base', '--run', 'r'])
  assert.deepEqual([r.base, r.created], ['feat/big', true])
  assert.ok(c.git(['ls-remote', join(c.tmp, 'origin.git'), 'refs/heads/feat/big']))
  assert.equal(c.cli(['ensure-base', '--run', 'r']).created, false)
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.equal(wt.behind_base, 0)
})

test('local mode merges without a checkout', (t) => {
  const c = new GateCase(t)
  c.project({ integrate: 'local' })
  const run = join(c.prof.state, 'r')
  mkdirSync(run, { recursive: true })
  writeJson(join(run, 'plan.json'), { base: 'lanes/r1' })
  assert.equal(c.cli(['ensure-base', '--run', 'r']).created, true)
  const a = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const b = c.cli(['worktree', '--run', 'r', '--lane', 'b']).worktree
  const ha = c.commitIn(a, 'a.txt', 'one\nTWO\nthree\n', 'a edits two')
  c.commitIn(b, 'a.txt', 'one\nzwei\nthree\n', 'b edits two')
  const rv = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.equal(rv.head, ha, 'local mode reviews the local branch')
  assert.equal(c.cli(['local-merge', '--run', 'r', '--lane', 'a', '--head', '0'.repeat(40)]).status, 'head_moved')
  const m = c.cli(['local-merge', '--run', 'r', '--lane', 'a', '--head', ha])
  assert.equal(m.status, 'merged')
  assert.equal(c.git(['rev-parse', 'lanes/r1'], c.proj), m.merge_sha)
  assert.equal(c.git(['show', 'lanes/r1:a.txt'], c.proj), 'one\nTWO\nthree')
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).status, 'merged')
  const cf = c.cli(['local-merge', '--run', 'r', '--lane', 'b'])
  assert.deepEqual([cf.status, cf.files], ['conflict', ['a.txt']])
  assert.equal(c.cli(['local-merge', '--run', 'r', '--lane', 'a']).noop, true, 'merging again changes nothing')
  // A base checked out in a worktree is refused: lanes merge into it with plumbing.
  c.git(['worktree', 'add', '-q', join(c.tmp, 'co'), 'lanes/r1'], c.proj)
  const r = c.cli(['ensure-base', '--run', 'r'], { check: false })
  assert.equal(r.ok, false)
})

// ---- review fixes -----------------------------------------------------------

test('default gates follow the run mode', (t) => {
  const c = new GateCase(t)
  c.project({})
  const run = join(c.prof.state, 'r')
  mkdirSync(run, { recursive: true })
  writeJson(join(run, 'plan.json'), { integrate: 'local', base: 'lanes/r' })
  const r = c.raw(['gate', '--run', 'r', '--lane', 'a', '--head', 'c'.repeat(40), '--gates', 'ci'])
  assert.ok(r.stderr.includes("unknown gate 'ci'; this run's gates: none"), 'a local run has no default CI gate: ' + r.stderr)
  const p = join(c.tmp, 'plan.json')
  writeJson(p, { tracks: ['A'], integrate: 'local', waves: [{ lanes: [{ slug: 'a', track: 'A', issues: [1] }] }] })
  assert.equal(c.cli(['validate', p]).ok, true)
  // A profile that names a CI gate cannot run locally.
  writeJson(join(c.proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', gates: ['ci'] })
  c.cli(['profile', '--write'], { cwd: c.proj })
  assert.ok(c.cli(['validate', p], { check: false }).errors.includes("gate 'ci': ci gates need GitHub PRs; this run is local"))
  writeJson(join(run, 'plan.json'), { integrate: 'squash' })
  c.fakeGh(`repos/acme/widgets/commits/${'c'.repeat(40)}/check-runs?per_page=100&page=1`, { check_runs: [] })
  c.fakeGh(`repos/acme/widgets/commits/${'c'.repeat(40)}/status?per_page=100`, { statuses: [] })
  const g = c.cli(['gate', '--run', 'r', '--lane', 'a', '--pr', '1', '--head', 'c'.repeat(40), '--gates', 'ci', '--wait', '0'], { check: false })
  assert.equal(g.gates[0].kind, 'ci', "results carry the gate's kind")
})

/** A lane branch approved at one head, and main moved on in a second clone (fetched into wt). */
function approvedAndMainMoved(c: GateCase, lane: [string, string, string], main: [string, string, string]) {
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const approved = c.commitIn(wt, ...lane)
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  const mainWt = join(c.tmp, 'mainwt')
  c.git(['clone', '-q', join(c.tmp, 'origin.git'), mainWt])
  c.commitIn(mainWt, ...main)
  c.git(['push', '-q', 'origin', 'HEAD:main'], mainWt)
  c.git(['fetch', '-q', 'origin'], wt)
  return { wt, approved }
}

test('head check accepts only clean updates', (t) => {
  const c = new GateCase(t)
  c.project({})
  const { wt, approved } = approvedAndMainMoved(c, ['b.txt', 'x\n', 'b'], ['m.txt', 'm\n', 'main moves'])
  const hc = (head: string) => c.cli(['head-check', '--run', 'r', '--lane', 'a', '--approved', approved, '--head', head])
  // A clean merge of the base.
  c.git(['merge', '-q', '--no-ff', 'origin/main', '-m', "Merge branch 'main' into wf/a"], wt)
  const clean = c.git(['rev-parse', 'HEAD'], wt)
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  assert.equal(hc(clean).ok, true)
  // The same merge with an extra edit: an evil merge.
  writeFileSync(join(wt, 'b.txt'), 'sneaky\n')
  c.git(['commit', '-q', '-a', '--amend', '--no-edit'], wt)
  const evil = c.git(['rev-parse', 'HEAD'], wt)
  c.git(['push', '-q', '-f', 'origin', 'wf/a'], wt)
  const r = hc(evil)
  assert.equal(r.ok, false)
  assert.ok(r.reason.includes('automatic merge'), r.reason)
  // A plain commit after the approval.
  c.git(['reset', '-q', '--hard', clean], wt)
  const plain = c.commitIn(wt, 'c.txt', 'y\n', 'more')
  c.git(['push', '-q', '-f', 'origin', 'wf/a'], wt)
  assert.ok(hc(plain).reason.includes('not a merge of the base'))
  assert.equal(hc(approved).same, true)
})

test('head check refuses a hand resolved conflict', (t) => {
  const c = new GateCase(t)
  c.project({})
  const { wt, approved } = approvedAndMainMoved(c, ['a.txt', 'one\nLANE\nthree\n', 'lane edits two'], ['a.txt', 'one\nMAIN\nthree\n', 'main edits two'])
  spawnSync('git', ['merge', '-q', 'origin/main'], { cwd: wt, env: c.env as NodeJS.ProcessEnv })
  writeFileSync(join(wt, 'a.txt'), 'one\nRESOLVED\nthree\n')
  c.git(['commit', '-q', '-am', "Merge branch 'main' into wf/a"], wt)
  const head = c.git(['rev-parse', 'HEAD'], wt)
  c.git(['push', '-q', 'origin', 'wf/a'], wt)
  const r = c.cli(['head-check', '--run', 'r', '--lane', 'a', '--approved', approved, '--head', head])
  assert.equal(r.ok, false)
})

test("local gate stops an older head's check and reruns on request", async (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify',
    run: 'if test -f slow; then sleep 2; echo OLD >> ../old-finished; fi; echo run >> ../verify-runs; test -f ok' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const ha = c.commitIn(wt, 'slow', '', 'slow head')
  let r = c.gate('--head', ha, '--gates', 'verify', '--wait', '0')
  assert.equal(r.state, 'pending')
  const pidFile = readdirSync(c.gatesDir).find((f) => f === `verify-${ha.slice(0, 12)}.pid`)
  assert.ok(pidFile, 'the check records its pid')
  const pidA = readJson(join(c.gatesDir, pidFile)).pid
  c.git(['rm', '-q', 'slow'], wt)
  c.git(['commit', '-q', '-m', 'fast head'], wt)
  const hb = c.git(['rev-parse', 'HEAD'], wt)
  r = c.gate('--head', hb, '--gates', 'verify', '--wait', '10')
  assert.equal(r.state, 'fail', 'no ok file yet')
  await sleep(0.3)
  assert.ok(!alive(pidA), "the older head's check was stopped")
  await sleep(2.5)
  assert.ok(!existsSync(join(c.prof.worktrees, 'old-finished')), 'the command (a child of the check, in its session) was stopped too')
  writeFileSync(join(c.prof.worktrees, 'gate-a', 'ok'), '')
  assert.equal(c.gate('--head', hb, '--gates', 'verify', '--wait', '0').state, 'fail', 'a finished result is kept')
  // --rerun forgets the result (the check runs again; the worktree reset drops the ok file).
  r = c.gate('--head', hb, '--gates', 'verify', '--rerun', '--wait', '10')
  assert.equal(r.state, 'fail')
  assert.equal(read(join(c.prof.worktrees, 'verify-runs')).split('run').length - 1, 2, 'ran again')
  const bad = c.raw(['gate', '--run', 'r', '--lane', 'a', '--head', '../x', '--gates', 'verify'])
  assert.ok(bad.stderr.includes('--head must be a commit sha'), bad.stderr)
})

test('rerun stops a running check first', async (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', run: 'echo start >> ../log; sleep 1; echo end >> ../log' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h = c.commitIn(wt, 'f', 'x', 'head')
  assert.equal(c.gate('--head', h, '--gates', 'verify', '--wait', '0').state, 'pending')
  await sleep(0.3)
  const r = c.gate('--head', h, '--gates', 'verify', '--rerun', '--wait', '10')
  assert.equal(r.state, 'pass')
  await sleep(1.2)
  assert.equal(read(join(c.prof.worktrees, 'log')), 'start\nstart\nend\n', 'the first copy was stopped')
})

test('gate kills only its own checks', (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', run: 'true' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h = c.commitIn(wt, 'f', 'x', 'head')
  mkdirSync(c.gatesDir, { recursive: true })
  const other = c.detached('sleep', ['30'])
  // An older head's check finished long ago and its pid now leads another session.
  writeJson(join(c.gatesDir, 'verify-0123456789ab.pid'), { pid: other, started: 'Mon Jan  1 00:00:00 2001' })
  const r = c.gate('--head', h, '--gates', 'verify', '--wait', '10')
  assert.equal(r.state, 'pass')
  assert.ok(alive(other), 'an unrelated session is never killed')
  assert.ok(!existsSync(join(c.gatesDir, 'verify-0123456789ab.pid')), "the older head's pid file is forgotten")
})

test('local gate works without procps', async (t) => {
  const c = new GateCase(t)
  c.env.PATH = c.pathWithout(['pkill', 'pgrep', 'ps'])
  c.project({ gates: [{ kind: 'local', name: 'verify', run: 'echo start >> ../log; if test -f slow; then sleep 31; fi; true' }] })
  c.reap('sleep 31')
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const ha = c.commitIn(wt, 'slow', '', 'slow head')
  for (let i = 0; i < 2; i++) {
    assert.equal(c.gate('--head', ha, '--gates', 'verify', '--wait', '0').state, 'pending')
    await sleep(0.3)
  }
  const log = join(c.prof.worktrees, 'log')
  assert.equal(read(log), 'start\n', 'a poll does not start a second copy')
  c.git(['rm', '-q', 'slow'], wt)
  c.git(['commit', '-q', '-m', 'fast head'], wt)
  const hb = c.git(['rev-parse', 'HEAD'], wt)
  const r = c.gate('--head', hb, '--gates', 'verify', '--wait', '10')
  assert.equal(r.state, 'pass', 'one JSON answer, no traceback')
  assert.deepEqual(procsRunning('sleep 31', c.tmp), [], "the slow head's command was stopped")
})

test('a local gate past its deadline fails with 124 and its processes are stopped', async (t) => {
  const c = new GateCase(t)
  // 0.02 minutes: a deadline of 1 s, kept by the check itself (no GNU `timeout`).
  c.project({ gates: [{ kind: 'local', name: 'verify', run: '(sleep 35; echo late >> ../late) & sleep 36', timeoutMin: 0.02 }] })
  c.reap('sleep 35')
  c.reap('sleep 36')
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h = c.commitIn(wt, 'f', 'x', 'head')
  const r = c.gate('--head', h, '--gates', 'verify', '--wait', '15')
  assert.equal(r.state, 'fail', JSON.stringify(r))
  assert.equal(r.result.rc, 124, 'the exit code GNU `timeout` gives')
  // The watchdog signals the group right after it writes the result: give a loaded runner time.
  let left: number[][] = []
  for (let i = 0; i < 25; i++) {
    await sleep(0.2)
    left = [procsRunning('sleep 35', c.tmp), procsRunning('sleep 36', c.tmp)]
    if (left.every((x) => x.length === 0)) break
  }
  assert.deepEqual(left, [[], []], "the check's whole process group was stopped")
  assert.ok(read(r.result.file).includes('(exit 124)'), read(r.result.file))
})

test('a local gate that ends before its deadline keeps its exit code', async (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', run: 'exit 3', timeoutMin: 0.02 }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h2 = c.commitIn(wt, 'f', 'y', 'head')
  const r2 = c.gate('--head', h2, '--gates', 'verify', '--wait', '15')
  assert.equal(r2.result.rc, 3, JSON.stringify(r2))
  await sleep(1.5)
  assert.equal(readJson(join(c.gatesDir, `verify-${h2.slice(0, 12)}.json`)).rc, 3, 'the watchdog wrote no 124 later')
  assert.deepEqual(procsRunning('sleep 1', c.tmp), [], 'the watchdog sleep was stopped')
})

test("a finished check's background leftovers are stopped", (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', run: '(sleep 29; echo late >> ../late) & true' }] })
  c.reap('sleep 29')
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const ha = c.commitIn(wt, 'f', '1', 'first')
  assert.equal(c.gate('--head', ha, '--gates', 'verify', '--wait', '10').state, 'pass')
  const hb = c.commitIn(wt, 'f', '2', 'second')
  c.gate('--head', hb, '--gates', 'verify', '--wait', '10')
  const sid = readJson(join(c.gatesDir, `verify-${hb.slice(0, 12)}.pid`)).pid
  c.gate('--head', c.commitIn(wt, 'f', '3', 'third'), '--gates', 'verify', '--wait', '10')
  // The first two heads' background sleeps were stopped when the next head started.
  assert.equal(procsRunning('sleep 29', c.tmp).length, 1, "only the newest head's leftover still runs")
  assert.notEqual(sid ?? null, null)
})

test('a check whose leader died is stopped before it runs again', async (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'verify', run: 'echo start >> ../log; sleep 33' }] })
  c.reap('sleep 33')
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h = c.commitIn(wt, 'f', 'x', 'head')
  assert.equal(c.gate('--head', h, '--gates', 'verify', '--wait', '0').state, 'pending')
  await sleep(0.5)
  const pidF = join(c.gatesDir, `verify-${h.slice(0, 12)}.pid`)
  process.kill(readJson(pidF).pid, 'SIGKILL') // only the leader dies, without a result
  await sleep(0.3)
  assert.equal(c.gate('--head', h, '--gates', 'verify', '--wait', '0').state, 'pending')
  await sleep(0.5)
  assert.equal(procsRunning('sleep 33', c.tmp).length, 1, "the first copy's command was stopped")
})

test('local gates of a lane run one at a time', (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'local', name: 'unit', run: 'echo built > out.tmp; sleep 1; cat out.tmp' },
    { kind: 'local', name: 'unit-e2e', run: 'echo e2e >> ../e2e-runs' }] })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const h = c.commitIn(wt, 'f', 'x', 'head')
  let r = c.gate('--head', h, '--gates', 'unit,unit-e2e', '--wait', '0')
  assert.deepEqual(r.gates.map((g: Json) => g.state), ['pending', 'pending'])
  assert.equal(r.gates[1].queued, 'unit-e2e', 'the second waits for the first: they share the worktree')
  assert.ok(!existsSync(join(c.prof.worktrees, 'e2e-runs')))
  r = c.gate('--head', h, '--gates', 'unit,unit-e2e', '--wait', '15')
  assert.equal(r.state, 'pass', JSON.stringify(r))
  assert.equal(read(join(c.prof.worktrees, 'e2e-runs')), 'e2e\n')
})

test('local merge guards', (t) => {
  const c = new GateCase(t)
  c.project({ integrate: 'local' })
  const a = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const ha = c.git(['rev-parse', 'HEAD'], a)
  const r = c.cli(['local-merge', '--run', 'r', '--lane', 'a', '--head', ha])
  assert.equal(r.status, 'merge_blocked', 'main is checked out in the primary checkout')
  writeJson(join(c.prof.state, 'r', 'plan.json'), { base: 'lanes/r' })
  c.cli(['ensure-base', '--run', 'r'])
  const m = c.cli(['local-merge', '--run', 'r', '--lane', 'a', '--head', ha])
  assert.deepEqual([m.status, m.noop], ['merged', true])
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).status, 'merged', 'a no-op merge is recorded too')
})

test('owner approve needs the pr', (t) => {
  const c = new GateCase(t)
  c.project({ gates: [{ kind: 'owner-approval', name: 'owner' }] })
  const r = c.raw(['owner-approve', '--run', 'r', '--lane', 'a', '--head', 'd'.repeat(40)])
  assert.ok(r.stderr.includes('--pr is required'), r.stderr)
})
