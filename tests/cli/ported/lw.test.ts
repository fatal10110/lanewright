// The CLI as a separate process: mailboxes, brokers, tracks, the barrier and the lock,
// validation, the profile, worktrees, agents and ci-wait.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, CLI_PATH, read, readJson, ROOT, sleep, writeFakeGh, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

const PROFILE = {
  repo: 'acme/widgets',
  root: '/nonexistent',
  base: 'main',
  branch: 'wf/{slug}',
  requiredChecks: ['test'],
  helpers: {
    lookup: { describe: 'one exact fact' },
    researcher: { describe: 'one batched investigation', perLane: 1 },
    scout: { describe: 'locate code', role: 'scout' },
    runner: { describe: 'run scoped commands', role: 'runner' },
  },
}

class LwCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(this.state)
    this.writeProfile(PROFILE)
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
  }

  writeProfile(prof: unknown) {
    writeJson(join(this.state, 'profile.json'), prof)
  }

  /** A bare origin with one commit on main, and a primary checkout cloned from it. */
  makeProject(): string {
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    const proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, proj])
    writeFileSync(join(proj, 'README.md'), 'x\n')
    this.git(['add', 'README.md'], proj)
    this.git(['commit', '-q', '-m', 'init'], proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], proj)
    mkdirSync(join(proj, '.lanewright', 'prompts'), { recursive: true })
    writeFileSync(join(proj, '.lanewright', 'prompts', 'checks.md'), 'Run `make test-one`.\n')
    return proj
  }

  projectProfile(proj: string, prof: unknown) {
    writeJson(join(proj, '.lanewright', 'profile.json'), prof)
  }
}

const kinds = (got: Json) => got.messages.map((m: Json) => m.kind)
const ids = (got: Json) => got.events.map((e: Json) => e.id)

// ---- mailboxes --------------------------------------------------------------

test('box cursor consumes in order', (t) => {
  const c = new LwCase(t)
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'orch', '--kind', 'ready', '--data', '{"pr": 7}', '--set', 'stage=review', '--set', 'pr=7'])
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'orch', '--kind', 'blocked'])
  const got = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'orch'])
  assert.deepEqual(kinds(got), ['ready', 'blocked'])
  assert.deepEqual(got.messages[0].data, { pr: 7 })
  const again = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'orch', '--wait', '0.2'])
  assert.equal(again.timeout, true)
  const st = c.cli(['state', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([st.stage, st.pr], ['review', 7])
})

test('recv wakes on send', async (t) => {
  const c = new LwCase(t)
  const later = sleep(0.3).then(() => c.cliAsync(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'review']))
  const got = await c.cliAsync(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '5'])
  await later
  assert.equal(got.messages[0].kind, 'review')
})

test('peek does not consume', (t) => {
  const c = new LwCase(t)
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'ready'])
  const p = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--peek'])
  assert.equal(p.messages[0].kind, 'ready')
  const got = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review'])
  assert.equal(got.messages[0].kind, 'ready')
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--wait', '0']).timeout, true)
})

test('drain skips stale messages', (t) => {
  const c = new LwCase(t)
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'no_change'])
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'ready'])
  assert.equal(c.cli(['drain', '--run', 'r', '--lane', 'a', '--box', 'review', '--kinds', 'no_change,blocked']).drained, 1)
  const got = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--peek'])
  assert.deepEqual(kinds(got), ['ready'])
  assert.equal(c.cli(['drain', '--run', 'r', '--lane', 'a', '--box', 'review']).drained, 1)
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--peek', '--wait', '0']).timeout, true)
})

test('stop releases waiters', (t) => {
  const c = new LwCase(t)
  c.cli(['stop', '--run', 'r'])
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '5']).stop, true)
})

// ---- brokers ----------------------------------------------------------------

test('ask needs live broker then round trips', (t) => {
  const c = new LwCase(t)
  const r = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', 'q'])
  assert.ok(r.error.includes('helper broker not running'), r.error)
  assert.equal(c.cli(['take', '--run', 'r', '--wait', '0']).timeout, true)
  const ask = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', '-', '--nowait'], { input: 'where is X?' })
  const take = c.cli(['take', '--run', 'r', '--wait', '1'])
  assert.equal(take.events[0].question, 'where is X?')
  c.cli(['answer', '--run', 'r', '--id', ask.id], { input: 'X.go:12' })
  const got = c.cli(['answer-wait', '--run', 'r', '--id', ask.id, '--wait', '1'])
  assert.equal(got.answer, 'X.go:12')
})

test('helper types come from the profile', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--wait', '0'])
  const r = c.raw(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'java-lookup', '--question', 'x'])
  assert.notEqual(r.status, 0)
  assert.ok(r.stderr.includes('lookup, researcher, runner, scout, merge'), r.stderr)
})

test('brokers take only their types', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'helper', '--wait', '0'])
  const r = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  assert.ok(r.error.includes('merge broker not running'), r.error)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{"pr": 5}', '--nowait'])
  const h = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'runner', '--question', 'npm test', '--nowait'])
  let got = c.cli(['take', '--run', 'r', '--broker', 'helper', '--wait', '0'])
  assert.deepEqual(ids(got), [h.id])
  got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  assert.deepEqual(ids(got), [m.id])
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', m.id, '--wait', '0']).pending, true)
})

test('taken request counts as live broker', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const old = new Date(Date.now() - 3 * 3600 * 1000)
  utimesSync(join(c.state, 'r', 'broker-merge.alive'), old, old)
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', m.id, '--wait', '0']).pending, true)
  let r = c.cli(['ask', '--run', 'r', '--from', 'b/review', '--type', 'merge', '--question', '{}', '--nowait'])
  assert.ok(r.error.includes('merge broker not running'), r.error)
  c.cli(['pause', '--secs', '0', '--run', 'r', '--broker', 'merge'])
  r = c.cli(['ask', '--run', 'r', '--from', 'b/review', '--type', 'merge', '--question', '{}', '--nowait'])
  assert.equal(r.pending, true)
})

test('relaunched broker requeues unanswered requests', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m1 = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  const m2 = c.cli(['ask', '--run', 'r', '--from', 'b/review', '--type', 'merge', '--question', '{}', '--nowait'])
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0']).events.length, 2)
  c.cli(['answer', '--run', 'r', '--id', m1.id, '--text', '{}'])
  const got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--requeue', '--wait', '0'])
  assert.deepEqual([ids(got), got.requeued], [[m2.id], 1])
})

test('unacked delivery is served again', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m1 = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  const m2 = c.cli(['ask', '--run', 'r', '--from', 'b/review', '--type', 'merge', '--question', '{}', '--nowait'])
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0']).events.length, 2)
  // The poller agent lost m2: the workflow acknowledges only m1, which its merge agent answered, so the
  // next take re-serves m2.
  c.cli(['answer', '--run', 'r', '--id', m1.id, '--text', '{}'])
  let got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--ack', m1.id, '--wait', '0'])
  assert.deepEqual([ids(got), got.requeued], [[m2.id], 1])
  // Received and still unanswered: the merger is serial, so nobody is working on it; it comes back.
  got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--ack', m2.id, '--wait', '0'])
  assert.deepEqual(ids(got), [m2.id])
  // Acknowledged and answered: nothing comes back.
  c.cli(['answer', '--run', 'r', '--id', m2.id, '--text', '{}'])
  got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--ack', m2.id, '--wait', '0'])
  assert.deepEqual(got.events, [])
  // An answered request is never re-served, acknowledged or not.
  const m3 = c.cli(['ask', '--run', 'r', '--from', 'c/review', '--type', 'merge', '--question', '{}', '--nowait'])
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  c.cli(['answer', '--run', 'r', '--id', m3.id, '--text', '{}'])
  assert.deepEqual(c.cli(['take', '--run', 'r', '--broker', 'merge', '--ack', '-', '--wait', '0']).events, [])
})

test('requeue ids serves an unanswered request again', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m1 = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  const m2 = c.cli(['ask', '--run', 'r', '--from', 'b/review', '--type', 'merge', '--question', '{}', '--nowait'])
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  // Both were received (acked), but no answer could be written for m1; m2 was answered.
  c.cli(['answer', '--run', 'r', '--id', m2.id, '--text', '{}'])
  const got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--ack', `${m1.id},${m2.id}`, '--requeue-ids', `${m1.id},${m2.id}`, '--wait', '0'])
  assert.deepEqual([ids(got), got.requeued], [[m1.id], 1], 'an answered request is never re-served')
})

function ageRequest(c: LwCase, id: string) {
  const p = join(c.state, 'r', 'requests', 'taken', `${id}.json`)
  const req = readJson(p)
  req.ts -= 5 * 3600
  writeJson(p, req)
}

test('requeue skips ended lanes and old requests', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'helper', '--wait', '0'])
  const old = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'runner', '--question', 'x', '--nowait'])
  const ended = c.cli(['ask', '--run', 'r', '--from', 'b/impl', '--type', 'runner', '--question', 'x', '--nowait'])
  const live = c.cli(['ask', '--run', 'r', '--from', 'c/impl', '--type', 'runner', '--question', 'x', '--nowait'])
  c.cli(['take', '--run', 'r', '--broker', 'helper', '--wait', '0'])
  ageRequest(c, old.id)
  c.cli(['state', '--run', 'r', '--lane', 'b', '--set', 'status=failed'])
  const got = c.cli(['take', '--run', 'r', '--broker', 'helper', '--requeue', '--wait', '0'])
  assert.deepEqual(ids(got), [live.id])
  for (const rid of [old.id, ended.id]) {
    const ans = c.cli(['answer-wait', '--run', 'r', '--id', rid, '--wait', '0']).answer
    assert.ok(ans.includes('dropped'), ans)
  }
})

test('dropped merge orphan answers retry', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const m = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait'])
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  ageRequest(c, m.id)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--requeue', '--wait', '0'])
  const ans = JSON.parse(c.cli(['answer-wait', '--run', 'r', '--id', m.id, '--wait', '0']).answer)
  assert.equal(ans.status, 'retry')
})

test('answer wait reports stop', (t) => {
  const c = new LwCase(t)
  c.cli(['take', '--run', 'r', '--wait', '0'])
  const h = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'runner', '--question', 'x', '--nowait'])
  c.cli(['stop', '--run', 'r'])
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', h.id, '--wait', '1']).stop, true)
})

// ---- tracks, barrier, lock --------------------------------------------------

test('markers are per epoch', (t) => {
  const c = new LwCase(t)
  for (const tr of ['A', 'B']) {
    c.cli(['finish-track', '--run', 'r', '--track', tr, '--epoch', '1'])
    c.cli(['barrier', '--run', 'r', '--wave', '0', '--track', tr, '--tracks', 'A,B', '--epoch', '1', '--wait', '0'])
  }
  assert.equal(c.cli(['take', '--run', 'r', '--tracks', 'A,B', '--epoch', '1', '--wait', '0']).stop, true)
  assert.equal(c.cli(['take', '--run', 'r', '--tracks', 'A,B', '--epoch', '2', '--wait', '0']).stop, false)
  const r = c.cli(['barrier', '--run', 'r', '--wave', '0', '--track', 'A', '--tracks', 'A,B', '--epoch', '2', '--wait', '0'])
  assert.deepEqual(r.waiting_for, ['B'])
})

test('take stops when all tracks finished', (t) => {
  const c = new LwCase(t)
  c.cli(['finish-track', '--run', 'r', '--track', 'A'])
  assert.equal(c.cli(['take', '--run', 'r', '--tracks', 'A,B', '--wait', '0']).stop, false)
  c.cli(['finish-track', '--run', 'r', '--track', 'B'])
  assert.equal(c.cli(['take', '--run', 'r', '--tracks', 'A,B', '--wait', '1']).stop, true)
})

test('lock is exclusive and reentrant', (t) => {
  const c = new LwCase(t)
  assert.equal(c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'a']).acquired, true)
  assert.equal(c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'a']).acquired, true)
  assert.equal(c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'b', '--wait', '0.2']).acquired, false)
  assert.equal(c.cli(['lock', 'release', '--run', 'r', '--owner', 'b']).released, false)
  assert.equal(c.cli(['lock', 'release', '--run', 'r', '--owner', 'a']).released, true)
  assert.equal(c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'b', '--wait', '0']).acquired, true)
})

test('stale lock is stolen', (t) => {
  const c = new LwCase(t)
  c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'a'])
  const r = c.cli(['lock', 'acquire', '--run', 'r', '--owner', 'b', '--stale-min', '0', '--wait', '0'])
  assert.deepEqual([r.acquired, r.stole_from], [true, 'a'])
})

test('barrier passes when every track arrives', (t) => {
  const c = new LwCase(t)
  c.cli(['state', '--run', 'r', '--lane', 'x', '--set', 'status=merged', '--set', 'pr=5'])
  let r = c.cli(['barrier', '--run', 'r', '--wave', '1', '--track', 'A', '--tracks', 'A,B', '--wait', '0'])
  assert.deepEqual(r.waiting_for, ['B'])
  r = c.cli(['barrier', '--run', 'r', '--wave', '1', '--track', 'B', '--tracks', 'A,B', '--wait', '0'])
  assert.equal(r.passed, true)
  assert.deepEqual(r.lines, ['x|merged||5|'])
})

// ---- validation and safety --------------------------------------------------

test('validate plan', (t) => {
  const c = new LwCase(t)
  const plan = {
    tracks: ['A', 'B'], waves: [
      { lanes: [{ slug: 'a', track: 'A', issues: [1], hot: ['h'] }, { slug: 'b', track: 'B', issues: [2], deps: ['a'], hot: ['h'] }] },
      { lanes: [{ slug: 'c', track: 'B', tasks: ['add a retry to the uploader'], deps: ['a', 'zz'] }] }],
  }
  const p = join(c.tmp, 'plan.json')
  writeJson(p, plan)
  const r = c.cli(['validate', p], { check: false })
  assert.equal(r.ok, false)
  assert.deepEqual([...r.errors].sort(), [
    'b: same-wave dep a is on another track (A)',
    'wave 0: hot group h spans tracks A and B',
    'c: unknown dep zz'].sort())
  const lane = plan.waves[0]!.lanes[0]!
  const cases: [Record<string, unknown>, string][] = [
    [{ issues: [] }, 'a: no issues and no tasks'],
    [{ issues: ['1'] }, 'a: issues must be a list of issue numbers'],
    [{ tasks: [''] }, 'a: tasks must be a list of task descriptions'],
    [{ implModel: '' }, 'a: implModel must be a model name or alias'],
    [{ implEffort: 'huge' }, 'a: implEffort must be low, medium, high, xhigh or max'],
    [{ branch: 'bad branch' }, "a: bad branch 'bad branch'"],
  ]
  for (const [bad, msg] of cases) {
    writeJson(p, { ...plan, waves: [{ lanes: [{ ...lane, ...bad }] }] })
    const errs = c.cli(['validate', p], { check: false }).errors
    assert.ok(errs.includes(msg), `${msg} not in ${JSON.stringify(errs)}`)
  }
  writeJson(p, { ...plan, waves: [{ lanes: [{ ...lane, slug: 'Bad Slug' }] }] })
  assert.ok(c.cli(['validate', p], { check: false }).errors.some((e: string) => e.includes('bad slug')))
})

test('validate applies the profile branch pattern', (t) => {
  const c = new LwCase(t)
  c.writeProfile({ ...PROFILE, branch: 'feature/{slug}', branchPattern: '(feature|fix)/\\d+-[a-z0-9-]+' })
  const plan = {
    tracks: ['A'], waves: [{ lanes: [
      { slug: '12-ok', track: 'A', issues: [12] },
      { slug: 'nope', track: 'A', issues: [13] },
      { slug: 'x', track: 'A', issues: [14], branch: 'fix/14-x' }] }],
  }
  const p = join(c.tmp, 'plan.json')
  writeJson(p, plan)
  const errs = c.cli(['validate', p], { check: false }).errors
  assert.deepEqual(errs.map((e: string) => e.split(':')[0]), ['nope'])
})

test('names reaching paths are validated', (t) => {
  const c = new LwCase(t)
  for (const args of [
    ['answer', '--run', 'r', '--id', '../x', '--text', 'y'],
    ['lock', 'acquire', '--run', 'r', '--name', '../m', '--owner', 'a', '--wait', '0'],
    ['barrier', '--run', 'r', '--wave', '../0', '--track', 'A', '--tracks', 'A', '--wait', '0'],
    ['state', '--run', 'r', '--lane', 'A b'],
    ['state', '--run', '../x', '--lane', 'a'],
    ['ask', '--run', 'r', '--from', 'a;b/impl', '--type', 'runner', '--question', 'x'],
  ]) {
    assert.notEqual(c.raw(args).status, 0, JSON.stringify(args))
  }
})

test('state dir is required', (t) => {
  const c = new LwCase(t)
  delete c.env.LW_STATE
  const r = c.raw(['status', '--run', 'r'])
  assert.notEqual(r.status, 0)
  assert.ok(r.stderr.includes('--state'), r.stderr)
})

// ---- profile and worktrees --------------------------------------------------

test('profile resolves files paths and defaults', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', text: { checks: '@prompts/checks.md' }, paths: { ref: '../ref' }, helpers: { runner: { describe: 'run things', role: 'runner' } } })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  assert.equal(prof.root, proj)
  assert.equal(prof.worktrees, `${proj}-worktrees`)
  assert.equal(prof.state, `${proj}-worktrees/.lanewright`)
  assert.deepEqual([prof.base, prof.branch], ['main', 'wf/{slug}'])
  assert.equal(prof.text.checks, 'Run `make test-one`.')
  assert.equal(prof.cli, String(CLI_PATH))
  assert.equal(prof.paths.ref, join(dirname(proj), 'ref'))
  assert.equal(readJson(join(prof.state, 'profile.json')).repo, 'acme/widgets')
})

test('profile reports errors', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'not a repo', branch: 'wf/x', helpers: { merge: { describe: 'x' }, scout: {} } })
  const r = c.cli(['profile'], { cwd: proj, check: false })
  assert.equal(r.ok, false)
  assert.deepEqual(r.errors, ['repo must be owner/name of the GitHub repository', 'branch must contain {slug}',
    "bad helper name 'merge'", 'helper scout: needs a describe line'])
})

test('worktree uses base branch template and setup', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', branch: 'lw/{slug}', worktreeSetup: 'echo ready > .setup-ran' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  c.env.LW_STATE = prof.state
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  const path = wt.worktree
  assert.deepEqual([path, wt.branch, wt.created], [join(prof.worktrees, 'wf-a'), 'lw/a', true])
  assert.deepEqual([wt.behind_base, wt.ahead_of_base], [0, 0])
  assert.equal(wt.setup.ok, true)
  assert.equal(read(join(path, '.setup-ran')), 'ready\n')
  const st = c.cli(['state', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([st.branch, st.stage], ['lw/a', 'impl'])
  const again = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([again.created, 'setup' in again], [false, false])
  c.git(['push', '-q', 'origin', 'lw/a'], path)
  const rv = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.equal(basename(rv.worktree), 'review-a')
  assert.equal(rv.setup.ok, true, 'the review worktree is set up too: the reviewer runs checks there')
  assert.ok(existsSync(join(rv.worktree, '.setup-ran')))
  assert.ok(!('setup' in c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])))
  c.cli(['stop', '--run', 'r'])
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).stop, true)
  const r = c.raw(['stopcheck', path])
  assert.equal(r.status, 3)
  assert.ok(r.stdout.includes('### STOP'), r.stdout)
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
  assert.ok(!existsSync(path))
})

test('drain refuses a lane that has not started', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  c.env.LW_STATE = prof.state
  c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  c.cli(['stop', '--run', 'r', '--drain'])
  assert.ok(!c.cli(['worktree', '--run', 'r', '--lane', 'a']).stop)
  assert.equal(c.cli(['worktree', '--run', 'r', '--lane', 'b']).drain, true)
})

test('example profiles resolve', (t) => {
  const c = new LwCase(t)
  const examples = join(ROOT, 'examples')
  const found = readdirSync(examples).sort().filter((d) => existsSync(join(examples, d, 'profile.json')))
  assert.ok(found.length > 0, 'no example profiles')
  for (const name of found) {
    const profFile = join(examples, name, 'profile.json')
    const proj = join(c.tmp, name)
    cpSync(join(examples, name), join(proj, '.lanewright'), { recursive: true })
    const root = readJson(profFile).root ?? '.'
    c.git(['init', '-q', join(proj, root)])
    const prof = c.cli(['profile'], { cwd: proj })
    assert.equal(prof.root, join(proj, root), profFile)
    for (const [k, v] of Object.entries(prof.text as Record<string, unknown>)) {
      if (typeof v === 'string') assert.ok(!v.startsWith('@'), `${profFile}: text.${k} was not inlined`)
    }
  }
})

// ---- review fixes -----------------------------------------------------------

test('send once skips a duplicate', (t) => {
  const c = new LwCase(t)
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'review'])
  c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'final', '--data', '{"reason": "unresolved"}'])
  let r = c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'final', '--once', '--data', '{"reason": "unresolved"}', '--set', 'status=unresolved'])
  assert.equal(r.skipped, true)
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).status, 'unresolved', '--set still applies')
  const got = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl'])
  assert.deepEqual(kinds(got), ['review', 'final'])
  r = c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'ci', '--once'])
  assert.equal(r.seq, 3, 'another kind goes through')
})

test('history drain lets a retried lane receive its final', (t) => {
  const c = new LwCase(t)
  const send = (...x: string[]) => c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'final', ...x])
  send('--data', '{"reason": "unresolved"}')
  c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl'])
  // A plain drain leaves the read final, which --once takes for a duplicate.
  assert.equal(c.cli(['drain', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kinds', 'final']).drained, 0)
  assert.equal(send('--once', '--data', '{"reason": "failed"}').skipped, true)
  assert.equal(c.cli(['drain', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kinds', 'final', '--history']).drained, 1)
  assert.equal(send('--once', '--data', '{"reason": "failed"}').seq, 2)
  const got = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl'])
  assert.deepEqual(got.messages.map((m: Json) => m.data.reason), ['failed'])
})

test('resume clears stop and drain', (t) => {
  const c = new LwCase(t)
  c.cli(['stop', '--run', 'r', '--drain'])
  c.cli(['stop', '--run', 'r'])
  assert.deepEqual([...c.cli(['resume', '--run', 'r']).cleared].sort(), ['DRAIN', 'STOP'])
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '0']).timeout, true)
})

test('validate refuses wave cycles and self deps', (t) => {
  const c = new LwCase(t)
  const plan = {
    tracks: ['A'], waves: [{ lanes: [
      { slug: 'a', track: 'A', issues: [1], deps: ['b'] },
      { slug: 'b', track: 'A', issues: [2], deps: ['a'] },
      { slug: 'c', track: 'A', issues: [3], deps: ['c'] }] }],
  }
  const p = join(c.tmp, 'plan.json')
  writeJson(p, plan)
  const errs: string[] = c.cli(['validate', p], { check: false }).errors
  assert.ok(errs.includes('c: depends on itself'), JSON.stringify(errs))
  assert.ok(errs.some((e) => e.startsWith('dependency cycle: a -> b -> a') || e.startsWith('dependency cycle: b -> a -> b')), JSON.stringify(errs))
})

test('worktree setup runs past one call and reruns after failure', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs; echo progress >&2; sleep 1.5; test -f ../ok' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  const root = prof.worktrees
  Object.assign(c.env, { LW_STATE: prof.state, LW_SETUP_TIMEOUT: '0.3' })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  // Output on stderr only, cut off by the wait: reported as still running, no crash.
  assert.deepEqual([wt.setup.ok, wt.setup.pending], [false, true])
  assert.ok(wt.setup.tail.includes('progress'), wt.setup.tail)
  const st = c.cli(['state', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([st.stage, st.setup_ok], ['impl', false], 'recorded before the setup ends')
  c.env.LW_SETUP_TIMEOUT = '10'
  let again = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([again.setup.ok, 'pending' in again.setup], [false, false], 'waits for the running setup')
  assert.equal(read(join(root, 'runs')), 'run\n', 'and does not start a second one')
  writeFileSync(join(root, 'ok'), '')
  again = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.deepEqual([again.created, again.setup.ok], [false, true], 'a failed setup reruns')
  assert.equal(read(join(root, 'runs')), 'run\nrun\n')
  assert.ok(!('setup' in c.cli(['worktree', '--run', 'r', '--lane', 'a'])), 'a good setup does not')
})

test('review worktree is not reset under a running setup', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs; touch generated.txt; sleep 1.5' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  Object.assign(c.env, { LW_STATE: prof.state, LW_SETUP_TIMEOUT: '10' })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  c.git(['push', '-q', 'origin', 'wf/a'], wt.worktree)
  c.env.LW_SETUP_TIMEOUT = '0.3'
  const rv = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.equal(rv.setup.pending, true)
  const gen = join(rv.worktree, 'generated.txt')
  assert.ok(existsSync(gen))
  const again = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.equal(again.setup.pending, true)
  assert.ok(existsSync(gen), 'no reset or clean while the setup runs')
  c.env.LW_SETUP_TIMEOUT = '10'
  const done = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.ok(!('setup' in done), 'the waited-for setup is recorded, not run again')
  assert.equal(read(join(prof.worktrees, 'runs')), 'run\nrun\n', 'one setup per worktree')
})

test('a review setup that ended between two calls is recorded, not run again', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs; sleep 1' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  Object.assign(c.env, { LW_STATE: prof.state, LW_SETUP_TIMEOUT: '10' })
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  c.git(['push', '-q', 'origin', 'wf/a'], wt.worktree)
  c.env.LW_SETUP_TIMEOUT = '0.2'
  assert.equal(c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review']).setup.pending, true)
  // A slow runner: the setup ends before the next call looks at it.
  const rc = join(prof.state, 'r', 'lanes', 'a', 'setup-review.rc')
  for (let i = 0; i < 100 && !existsSync(rc); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  assert.ok(existsSync(rc), 'the setup ended')
  const done = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  assert.ok(!('setup' in done), JSON.stringify(done))
  assert.equal(read(join(prof.worktrees, 'runs')), 'run\nrun\n', 'one setup per worktree')
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a']).setup_ok_review, true)
})

test('a reused setup pid is not taken for the setup', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  Object.assign(c.env, { LW_STATE: prof.state, LW_SETUP_TIMEOUT: '5' })
  c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  const lane = join(prof.state, 'r', 'lanes', 'a')
  const other = c.detached('sleep', ['30'])
  // The setup died with the container; its pid now belongs to another group leader.
  unlinkSync(join(lane, 'setup-impl.rc'))
  writeJson(join(lane, 'setup-impl.pid'), { pid: other, started: 'Mon Jan  1 00:00:00 2001' })
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'setup_ok=false'])
  const again = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.equal(again.setup.ok, true, JSON.stringify(again))
  assert.equal(read(join(prof.worktrees, 'runs')), 'run\nrun\n')
})

test('a running setup is seen without ps', (t) => {
  const c = new LwCase(t)
  const fake = c.pathWithout(['ps'])
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs; sleep 1.5' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  Object.assign(c.env, { LW_STATE: prof.state, LW_SETUP_TIMEOUT: '0.3', PATH: fake })
  assert.equal(c.cli(['worktree', '--run', 'r', '--lane', 'a']).setup.pending, true)
  c.env.LW_SETUP_TIMEOUT = '10'
  assert.equal(c.cli(['worktree', '--run', 'r', '--lane', 'a']).setup.ok, true)
  assert.equal(read(join(prof.worktrees, 'runs')), 'run\n', 'waited for, not started twice')
})

test('agents lists slim types and installs them', (t) => {
  const c = new LwCase(t)
  const env = { ...c.env }
  delete env.LW_STATE
  c.env = env
  const rows: Record<string, Json> = Object.fromEntries(JSON.parse(c.raw(['agents']).stdout).agents.map((x: Json) => [x.name, x]))
  assert.deepEqual(new Set(Object.keys(rows)), new Set(['brief', 'coord', 'deliver', 'impl', 'merge', 'review', 'runner', 'scout'].map((x) => 'lw-' + x)))
  assert.equal(rows['lw-coord'].tools, 'Bash', 'a coordination step gets Bash only')
  for (const name of ['lw-coord', 'lw-deliver', 'lw-merge', 'lw-runner', 'lw-scout', 'lw-brief']) {
    assert.ok(![undefined, null, 'inherit'].includes(rows[name].model), name + ' runs on a cheap model by default')
    assert.ok(rows[name].maxTurns, name + ' has a turn cap')
  }
  for (const name of ['lw-impl', 'lw-review']) assert.equal(rows[name].model, 'inherit')
  for (const x of Object.values(rows)) {
    const tools: string[] = x.tools.split(', ')
    assert.ok(!tools.includes('Agent'), 'no agent spawns agents')
    assert.ok(!tools.some((tl) => tl.startsWith('mcp__')), 'no MCP tools')
  }
  const dest = join(c.tmp, 'agents')
  let got = c.cli(['agents', '--install', '--dir', dest])
  assert.equal(got.installed.length, 8)
  assert.equal(read(join(dest, 'lw-coord.md')), read(join(ROOT, 'agents', 'lw-coord.md')))
  assert.equal(c.cli(['agents', '--install', '--dir', dest]).unchanged.length, 8)
  // A copy edited in the project (say a higher turn cap) is kept unless --force.
  writeFileSync(join(dest, 'lw-coord.md'), 'edited\n')
  got = c.cli(['agents', '--install', '--dir', dest])
  assert.deepEqual([got.kept, read(join(dest, 'lw-coord.md'))], [['lw-coord'], 'edited\n'])
  assert.ok(got.note.includes('--force'), got.note)
  assert.deepEqual(c.cli(['agents', '--install', '--dir', dest, '--force']).updated, ['lw-coord'])
  // A copy an older lanewright installed, never edited since, is updated without --force.
  const rec = readJson(join(dest, '.lanewright-agents.json'))
  writeFileSync(join(dest, 'lw-merge.md'), 'old shipped\n')
  rec['lw-merge.md'] = createHash('sha256').update('old shipped\n').digest('hex')
  writeJson(join(dest, '.lanewright-agents.json'), rec)
  assert.deepEqual(c.cli(['agents', '--install', '--dir', dest]).updated, ['lw-merge'])
})

test('profile checks helper roles and agent types', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', helpers: { x: { describe: 'd', role: 'impl' } }, agentTypes: { coord: 5, nope: 't' } })
  let errs: string[] = c.cli(['profile'], { cwd: proj, check: false }).errors
  assert.ok(errs.some((e) => e.startsWith('agentTypes maps a role')), JSON.stringify(errs))
  c.projectProfile(proj, { repo: 'acme/widgets', agentTypes: { impl: '' } })
  assert.ok(c.cli(['profile'], { cwd: proj, check: false }).errors.some((e: string) => e.startsWith('agentTypes maps a role')),
    'an empty name is not a silent opt-in to every tool')
  c.projectProfile(proj, { repo: 'acme/widgets', helpers: { x: { describe: 'd', role: 'impl' } }, agentTypes: { coord: 5, nope: 't' } })
  errs = c.cli(['profile'], { cwd: proj, check: false }).errors
  assert.ok(errs.some((e) => e.startsWith('helper x: role must be one of scout, runner')), JSON.stringify(errs))
  assert.ok(errs.some((e) => e.startsWith('agentTypes maps a role')), JSON.stringify(errs))
  c.projectProfile(proj, { repo: 'acme/widgets', helpers: { x: { describe: 'd', role: 'runner' } }, agentTypes: { coord: [], impl: 'my-impl' } })
  assert.ok(!('errors' in c.cli(['profile'], { cwd: proj })))
})

test('profile refuses a bad setup wait', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  for (const bad of ['8m', 600, 0, true]) {
    c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetupWait: bad })
    const r = c.cli(['profile'], { cwd: proj, check: false })
    assert.equal(r.ok, false, String(bad))
    assert.ok(r.errors.some((e: string) => e.startsWith('worktreeSetupWait')), JSON.stringify(r))
  }
})

test('worktree setup reruns when its call was cut off', (t) => {
  const c = new LwCase(t)
  const proj = c.makeProject()
  c.projectProfile(proj, { repo: 'acme/widgets', worktreeSetup: 'echo run >> ../runs' })
  const prof = c.cli(['profile', '--write'], { cwd: proj })
  c.env.LW_STATE = prof.state
  c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  // The agent call died during the setup: the state says not done, nothing runs any more.
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'setup_ok=false'])
  unlinkSync(join(prof.state, 'r', 'lanes', 'a', 'setup-impl.rc'))
  const again = c.cli(['worktree', '--run', 'r', '--lane', 'a'])
  assert.equal(again.setup.ok, true)
  assert.equal(read(join(prof.worktrees, 'runs')), 'run\nrun\n')
})

test('ci wait reads every page and commit statuses', (t) => {
  const c = new LwCase(t)
  const fake = join(c.tmp, 'fakegh')
  mkdirSync(fake)
  const gh = join(c.tmp, 'gh.cjs')
  writeFakeGh(gh, { missing: '{}', amp: true })
  c.writeProfile({ ...PROFILE, requiredChecks: ['test', 'legacy-ci'] })
  Object.assign(c.env, { LW_GH: gh, FAKE_GH: fake, LW_CI_POLL: '0.05' })
  const head = 'a'.repeat(40)
  const base = join(fake, `repos_acme_widgets_commits_${head}_`)
  const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `job${i}`, status: 'completed', conclusion: 'success' }))
  writeJson(base + 'check-runs_per_page=100_page=1.json', { check_runs: page1 })
  writeJson(base + 'check-runs_per_page=100_page=2.json', { check_runs: [{ id: 200, name: 'test', status: 'completed', conclusion: 'success' }] })
  writeJson(base + 'status_per_page=100.json', { statuses: [{ id: 1, context: 'legacy-ci', state: 'pending' }] })
  let r = c.cli(['ci-wait', '--run', 'r', '--head', head, '--wait', '0'])
  assert.deepEqual([r.state, r.pending], ['pending', ['legacy-ci']], 'the status counts, the second page is read')
  writeJson(base + 'status_per_page=100.json', { statuses: [{ id: 1, context: 'legacy-ci', state: 'failure', target_url: 'https://ci.example/1' }] })
  r = c.cli(['ci-wait', '--run', 'r', '--head', head, '--wait', '0'])
  assert.deepEqual([r.state, r.failed[0].name], ['failure', 'legacy-ci'])
  writeJson(base + 'status_per_page=100.json', { statuses: [{ id: 1, context: 'legacy-ci', state: 'success' }] })
  assert.equal(c.cli(['ci-wait', '--run', 'r', '--head', head, '--wait', '0']).passed, 102)
})
