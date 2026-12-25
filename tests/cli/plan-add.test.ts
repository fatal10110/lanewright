// lw plan add (#168): lanes added to a running dependency-graph run.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeFakeGh, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

function setup(t: TestContext, lanes: Json[] = [{ slug: 'a', issues: [1] }], plan: Json = { lanes }) {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
  c.env.LW_STATE = state
  c.env.LW_POLL = '0.05'
  const planFile = join(state, 'r', 'plan.json')
  writeJson(planFile, plan)
  let n = 0
  const input = (l: unknown) => {
    const file = join(c.tmp, `add${n++}.json`)
    writeJson(file, l)
    return file
  }
  const add = (l: unknown) => c.cli(['plan', 'add', '--run', 'r', input(l)])
  const claim = (worker = 'w1', ...more: string[]) => c.cli(['claim', '--run', 'r', '--worker', worker, '--epoch', '1', '--wait', '0', ...more])
  const status = () => c.cli(['status', '--run', 'r'])
  const watch = () => c.cli(['watch', '--run', 'r', '--wait', '0'])
  const start = (worker: string, epoch = '1') => c.cli(['release-worker', '--run', 'r', '--worker', worker, '--epoch', epoch])
  const finish = (worker: string, epoch = '1') => c.cli(['finish-track', '--run', 'r', '--track', worker, '--epoch', epoch])
  const merged = (lane: string) => c.cli(['state', '--run', 'r', '--lane', lane, '--set', 'status=merged'])
  return { c, state, planFile, input, add, claim, status, watch, start, finish, merged }
}

test('a lane added to the plan is appended and claimed after the planned ones', (t) => {
  const s = setup(t)
  assert.deepEqual(s.add([{ slug: 'b', issues: [2] }]), { ok: true, added: ['b'] })
  assert.deepEqual(s.add({ lanes: [{ slug: 'c', issues: [3], deps: ['b'] }] }).added, ['c'])
  assert.deepEqual(JSON.parse(readFileSync(s.planFile, 'utf8')).lanes.map((l: Json) => l.slug), ['a', 'b', 'c'])
  assert.equal(s.claim().lane, 'a')
  assert.equal(s.claim('w2').lane, 'b')
})

test('plan add refuses a bad addition and leaves plan.json untouched', (t) => {
  const s = setup(t)
  const before = readFileSync(s.planFile, 'utf8')
  const refused = (lanes: unknown, error: RegExp) => {
    const r = s.c.raw(['plan', 'add', '--run', 'r', s.input(lanes)])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    const got = JSON.parse(r.stdout)
    assert.equal(got.ok, false)
    assert.match(got.errors.join('\n'), error)
    assert.equal(readFileSync(s.planFile, 'utf8'), before)
  }
  refused([{ slug: 'b', issues: [2], deps: ['nope'] }], /b: unknown dep nope/)
  refused([{ slug: 'a', issues: [2] }], /duplicate slug a/)
  refused([{ slug: 'b', issues: [2] }, { slug: 'b', issues: [3] }], /duplicate slug b/)
  refused([{ slug: 'b', issues: [2], deps: ['c'] }, { slug: 'c', issues: [3], deps: ['b'] }], /dependency cycle/)
  refused([{ slug: 'b', issues: [2], touches: ['src/*.ts'] }], /b: touches .* must be a repo-relative/)
  refused([{ slug: 'b', issues: [2], urgent: 'yes' }], /b: urgent must be true or false/)
  refused([], /non-empty list of lanes/)
  refused({ slug: 'b' }, /non-empty list of lanes/)
  s.c.cli(['state', '--run', 'r', '--lane', 'old', '--set', 'status=merged'])
  refused([{ slug: 'old', issues: [2] }], /already has a lane state/)
  assert.equal(s.claim().lane, 'a', 'the run goes on')
})

test('plan add refuses a waves plan', (t) => {
  const s = setup(t, [], { tracks: ['t1'], waves: [{ lanes: [{ slug: 'a', issues: [1], track: 't1' }] }] })
  const before = readFileSync(s.planFile, 'utf8')
  const r = s.c.raw(['plan', 'add', '--run', 'r', s.input([{ slug: 'b', issues: [2] }])])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /waves plan/)
  assert.equal(readFileSync(s.planFile, 'utf8'), before)
})

test('urgent lanes are claimed before the pending ones; deps and overlaps still hold them', (t) => {
  const s = setup(t, [{ slug: 'a', issues: [1], touches: ['src'] }, { slug: 'b', issues: [2] }])
  assert.equal(s.claim().lane, 'a')
  s.add([{ slug: 'over', issues: [3], touches: ['src/x.ts'], urgent: true }, { slug: 'dep', issues: [4], deps: ['a'], urgent: true },
    { slug: 'late', issues: [5] }, { slug: 'now', issues: [6], urgent: true }])
  assert.equal(s.claim('w2').lane, 'now')
  assert.equal(s.claim('w3').lane, 'b')
  assert.equal(s.claim('w4').lane, 'late')
  assert.equal(s.claim('w5').wait, true, 'the dep and the overlap hold the urgent lanes')
  s.merged('a')
  assert.equal(s.claim('w5').lane, 'over')
  assert.equal(s.claim('w6').lane, 'dep')
})

test('a plan with no priority is claimed in plan order', (t) => {
  const s = setup(t, ['c', 'a', 'b'].map((slug, i) => ({ slug, issues: [i + 1] })))
  assert.deepEqual(['w1', 'w2', 'w3'].map((w) => s.claim(w).lane), ['c', 'a', 'b'])
})

test('a red base holds an urgent lane, and an added base fix takes a free slot first', (t) => {
  const s = setup(t)
  const fake = join(s.c.tmp, 'fakegh')
  mkdirSync(fake)
  const gh = join(s.c.tmp, 'gh.cjs')
  writeFakeGh(gh, { missing: '404' })
  Object.assign(s.c.env, { LW_CI_POLL: '0', LW_GH: gh, FAKE_GH: fake })
  writeJson(join(s.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent', base: 'main', ci: { required: ['unit'] } })
  const reply = (path: string, obj: unknown) => writeJson(join(fake, path.replace(/[/?]/g, '_') + '.json'), obj)
  const sha = 'b'.repeat(40)
  reply('repos/acme/widgets/commits?sha=main&per_page=10', [{ sha }])
  reply(`repos/acme/widgets/commits/${sha}/check-runs?per_page=100&page=1`, { check_runs: [{ id: 1, name: 'unit', status: 'completed', conclusion: 'failure' }] })
  reply(`repos/acme/widgets/commits/${sha}/status?per_page=100`, { statuses: [] })
  writeFileSync(join(s.state, 'r', 'base-red.json'), JSON.stringify({ base: 'main', sha, checks: ['unit'], waiting: [], since: 1, checked: 0 }))
  s.add([{ slug: 'hot', issues: [2], urgent: true }, { slug: 'fix', issues: [3], fixesBase: true }])
  assert.equal(s.claim().lane, 'fix')
  assert.equal(s.claim('w2').wait, true, 'no new lane but the fix')
})

test('status and watch count added lanes; one added after the last worker finished is reported with what to relaunch', (t) => {
  const s = setup(t)
  s.start('w1')
  assert.equal(s.claim().lane, 'a')
  s.add([{ slug: 'b', issues: [2], deps: ['a'] }])
  assert.deepEqual(s.status().added_unclaimed, { lanes: ['b'] }, 'a worker still runs')
  s.merged('a')
  assert.equal(s.watch().ended, false, 'the added lane is not finished')
  assert.equal(s.claim('w1', '--done', 'a=merged').lane, 'b')
  assert.equal(s.status().added_unclaimed, undefined)
  s.merged('b')
  assert.equal(s.claim('w1', '--done', 'b=merged').done, true)
  s.finish('w1')
  assert.equal(s.watch().ended, true)

  const got = s.add([{ slug: 'c', issues: [3] }])
  assert.equal(got.relaunch.epoch, '2')
  assert.deepEqual(got.relaunch.workers, ['w1'])
  assert.match(got.relaunch.note, /lw engine --run r --epoch 2 --workers w1 --out <file>/)
  assert.deepEqual(s.status().added_unclaimed.relaunch, got.relaunch)
  const w = s.watch()
  assert.equal(w.ended, false)
  assert.deepEqual(w.changes.map((c: Json) => [c.event, c.lanes]), [['added_unclaimed', ['c']]])
  assert.equal(s.watch().timeout, true, 'reported once')
  // The relaunched worker is running again: nothing left to relaunch.
  s.start('w1', '2')
  assert.equal(s.status().added_unclaimed.relaunch, undefined)
})

test('the latest launch is the one a worker started in last, whatever its epoch is called', (t) => {
  const s = setup(t)
  for (const [first, last] of [['2', 'retry'], ['e9', 'e10']]) {
    s.start('w1', first)
    s.finish('w1', first)
    s.start('w1', last)
    s.add([{ slug: `b-${last}`, issues: [2] }])
    assert.equal(s.status().added_unclaimed.relaunch, undefined, `${last} still runs`)
    s.finish('w1', last)
    assert.ok(s.status().added_unclaimed.relaunch)
  }
})

test('no relaunch for lanes a new launch could not claim, until what they wait on lands', (t) => {
  const s = setup(t, [{ slug: 'a', issues: [1], touches: ['src'] }])
  s.start('w1')
  s.claim()
  s.c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=awaiting_owner', '--set', 'pr=5'])
  s.claim('w1', '--done', 'a=awaiting_owner')
  s.finish('w1')
  const got = s.add([{ slug: 'dep', issues: [2], deps: ['a'] }, { slug: 'next', issues: [3], deps: ['dep'] }, { slug: 'over', issues: [4], touches: ['src/x.ts'] }])
  assert.equal(got.relaunch, undefined)
  assert.deepEqual(Object.keys(got.waiting), ['dep', 'next', 'over'])
  const held = s.status().added_unclaimed
  assert.equal(held.relaunch, undefined)
  assert.deepEqual(held.lanes, ['dep', 'next', 'over'])
  assert.equal(held.waiting.dep, 'a is awaiting_owner')
  assert.equal(held.waiting.next, 'a is awaiting_owner')
  assert.match(held.waiting.over, /a is awaiting_owner, and a holds an unlanded PR/)
  assert.deepEqual(s.watch().changes.filter((c: Json) => c.event === 'added_unclaimed'), [])
  s.merged('a')
  const landed = s.status().added_unclaimed
  assert.equal(landed.waiting, undefined)
  assert.equal(landed.relaunch.epoch, '2')
  assert.deepEqual(s.watch().changes.filter((c: Json) => c.event === 'added_unclaimed').length, 1)
})

test('an added base fix is not held by a finished lane that waits for the base', (t) => {
  const s = setup(t, [{ slug: 'a', issues: [1], touches: ['src'] }])
  const other = join(s.state, 'o')
  mkdirSync(other)
  writeJson(join(other, 'plan.json'), { lanes: [{ slug: 'x', issues: [7], touches: ['lib'] }, { slug: 'busy', issues: [8] }] })
  s.c.cli(['state', '--run', 'o', '--lane', 'x', '--set', 'status=failed', '--set', 'pr=9'])
  s.c.cli(['claim', '--run', 'o', '--worker', 'w1', '--epoch', '1', '--wait', '0'])
  s.start('w1')
  s.claim()
  s.c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=failed', '--set', 'pr=5'])
  s.claim('w1', '--done', 'a=failed')
  s.finish('w1')
  const red = (run: string, waiting: string[]) => writeJson(join(s.state, run, 'base-red.json'), { base: 'main', sha: 'b'.repeat(40), checks: ['unit'], waiting, since: 1, checked: 0 })
  red('r', ['a'])
  red('o', ['x'])
  const got = s.add([{ slug: 'fix', issues: [2], touches: ['src/x', 'lib/y'], fixesBase: true }, { slug: 'plain', issues: [3], touches: ['src/z'] }])
  assert.ok(got.relaunch, 'the fix can start')
  assert.deepEqual(Object.keys(got.waiting), ['plain'])
})

test('after a drain or a stop the relaunch note names lw resume first', (t) => {
  for (const mode of [['--drain'], []]) {
    const s = setup(t)
    s.start('w1')
    s.claim()
    s.c.cli(['stop', '--run', 'r', ...mode])
    s.merged('a')
    s.claim('w1', '--done', 'a=merged')
    s.finish('w1')
    assert.match(s.add([{ slug: 'b', issues: [2] }]).relaunch.note, /lw resume --run r` first, then run `lw engine --run r --epoch 2/)
    s.c.cli(['resume', '--run', 'r'])
    assert.doesNotMatch(s.status().added_unclaimed.relaunch.note, /lw resume/)
    s.start('w1', '2')
    assert.equal(s.c.cli(['claim', '--run', 'r', '--worker', 'w1', '--epoch', '2', '--wait', '0']).lane, 'b')
  }
})

test('adding lanes does not report stale_engine; another edit of the plan still does', async (t) => {
  const s = setup(t)
  const copy = join(s.c.tmp, 'lanes.js')
  const engine = () => s.c.cli(['engine', '--run', 'r', '--workers', 'w1', '--out', copy])
  engine()
  s.add([{ slug: 'b', issues: [2] }])
  assert.equal(s.status().stale_engine, undefined)
  const plan = () => JSON.parse(readFileSync(s.planFile, 'utf8'))
  writeJson(s.planFile, { ...plan(), base: 'next' })
  assert.ok(s.status().stale_engine)
  // A copy written after an addition holds the lane: a later edit of that lane is stale.
  engine()
  s.add([{ slug: 'c', issues: [3] }])
  assert.equal(s.status().stale_engine, undefined)
  const edited = plan()
  edited.lanes[1].issues = [9]
  writeJson(s.planFile, edited)
  assert.ok(s.status().stale_engine)
})
