// A merged lane is never rerun or downgraded (#70): no state write moves a lane off merged (it keeps
// its status, merge_sha and pr), lw worktree refuses a finished lane unless it is retried, and lw
// claim's answer carries the grant the engine checks before it starts a lane.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { claimGrant } from '../../src/shared/names.ts'
import { Case, GIT_ENV, readJson, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const MERGED = { status: 'merged', pr: 7, merge_sha: 'abc1234', stage: 'merge' }

class GuardCase extends Case {
  state = ''

  constructor(t: TestContext) {
    super(t)
    Object.assign(this.env, GIT_ENV)
  }

  override git(args: string[], cwd?: string): string {
    return super.git(args, cwd, this.env)
  }

  /** A state dir without a repository (state, send, claim). */
  bare() {
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    this.env.LW_STATE = this.state
  }

  /** A project with a local bare origin (worktree). */
  project() {
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    const proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, proj])
    writeFileSync(join(proj, 'a.txt'), 'one\n')
    this.git(['add', 'a.txt'], proj)
    this.git(['commit', '-q', '-m', 'init'], proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], proj)
    mkdirSync(join(proj, '.lanewright'), { recursive: true })
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets' })
    const prof = this.cli(['profile', '--write'], { cwd: proj })
    this.state = prof.state
    this.env.LW_STATE = this.state
    return prof
  }

  put(slug: string, st: Record<string, unknown>) {
    mkdirSync(join(this.state, 'r', 'lanes', slug), { recursive: true })
    writeJson(join(this.state, 'r', 'lanes', slug, 'state.json'), { lane: slug, ...st })
  }

  saved(slug: string): Json {
    return readJson(join(this.state, 'r', 'lanes', slug, 'state.json'))
  }
}

test('lw state --set never moves a lane off merged: status, merge_sha and pr stay, the output says so', (t) => {
  const c = new GuardCase(t)
  c.bare()
  c.put('a', MERGED)
  const o = c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=no_change', '--set', 'pr=9', '--set', 'stage=review'])
  assert.deepEqual(o.kept_merged, { status: 'no_change', pr: 9 })
  assert.match(o.warning, /lane a is merged: it keeps its status, merge_sha and pr/)
  const st = c.saved('a')
  assert.equal(st.status, 'merged')
  assert.equal(st.pr, 7)
  assert.equal(st.merge_sha, 'abc1234')
  assert.equal(st.stage, 'review', 'other keys are still written')
  assert.equal(st.kept_merged, undefined, 'the note is output, not state')
  // A write that leaves the merged keys alone says nothing.
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'stage=merge']).kept_merged, undefined)
})

test('lw send --set status=no_change on a merged lane (a rerun\'s no_change) keeps it merged, also through --once', (t) => {
  const c = new GuardCase(t)
  c.bare()
  c.put('a', MERGED)
  const o = c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'no_change', '--data', '{"summary":"nothing to do"}', '--set', 'status=no_change'])
  assert.equal(o.seq, 1)
  assert.deepEqual(o.kept_merged, { status: 'no_change' })
  const again = c.cli(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'no_change', '--once', '--data', '{}', '--set', 'status=no_change', '--set', 'merge_sha='])
  assert.equal(again.skipped, true)
  assert.deepEqual(Object.keys(again.kept_merged).sort(), ['merge_sha', 'status'])
  const st = c.saved('a')
  assert.deepEqual([st.status, st.pr, st.merge_sha], ['merged', 7, 'abc1234'])
})

test('a write that records merged again (lw landed, a local merge) still sets merge_sha and pr; a lane not merged yet takes any status', (t) => {
  const c = new GuardCase(t)
  c.bare()
  c.put('a', MERGED)
  const o = c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=merged', '--set', 'merge_sha=def5678', '--set', 'pr=9'])
  assert.equal(o.kept_merged, undefined)
  assert.deepEqual([o.status, o.pr, o.merge_sha], ['merged', 9, 'def5678'])
  c.put('b', { status: 'merge_blocked', pr: 3 })
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'b', '--set', 'status=no_change']).status, 'no_change')
})

test('lw worktree refuses a merged lane, and any other finished lane unless it was set active (retried); --remove still works', (t) => {
  const c = new GuardCase(t)
  const prof = c.project()
  for (const [st, refused] of [[MERGED, true], [{ status: 'no_change' }, true], [{ status: 'blocked' }, true], [{ status: 'skipped' }, true],
    [{ status: 'active', claim: { worker: 'w1', epoch: '2', retried: true, retried_from: 'blocked' } }, false], [{ status: 'stopped' }, false], [{}, false]] as const) {
    c.put('a', st)
    const r = c.raw(['worktree', '--run', 'r', '--lane', 'a'])
    const o = JSON.parse(r.stdout)
    if (refused) {
      assert.equal(r.status, 1, `${JSON.stringify(st)}: exit 1`)
      assert.equal(o.refused, true)
      assert.equal(o.status, (st as any).status)
      assert.match(o.error, /a finished lane must not run again/)
      if ((st as any).status === 'merged') assert.match(o.error, /lane a is merged \(PR 7\)/)
      assert.ok(!c.saved('a').worktree, 'the refused lane records no worktree')
    } else {
      assert.equal(r.status, 0, `${JSON.stringify(st)}: ${r.stderr}`)
      assert.equal(o.worktree, join(prof.worktrees, 'wf-a'))
      c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
    }
  }
  // A lane merged while its worktree existed: reuse is refused, removal (after the final merged) is not.
  c.put('a', {})
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  c.put('a', { ...MERGED, worktree: wt })
  assert.equal(c.raw(['worktree', '--run', 'r', '--lane', 'a']).status, 1)
  assert.equal(c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove']).removed, wt)
})

test('lw claim answers a granted lane with its grant for the worker and epoch, also when it offers the lane again', (t) => {
  const c = new GuardCase(t)
  c.bare()
  writeJson(join(c.state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }] })
  const claim = (...extra: string[]) => c.cli(['claim', '--run', 'r', '--worker', 'w1', '--epoch', '2', '--wait', '0', ...extra])
  const first = claim()
  assert.equal(first.lane, 'a')
  assert.equal(first.grant, claimGrant('r', 'a', 'w1', '2'))
  assert.match(first.grant, /^g[0-9a-f]{8}$/, 'opaque: not built from the names the claim agent sees')
  // The answer was lost on the way: the next claim offers a again, with the same grant.
  const again = claim()
  assert.equal(again.reclaimed, true)
  assert.equal(again.grant, claimGrant('r', 'a', 'w1', '2'))
  // Once a merged, the answer carries no lane and no grant.
  const done = claim('--holding', 'a', '--done', 'a=merged')
  assert.equal(done.done, true)
  assert.equal(done.lane, undefined)
  assert.equal(done.grant, undefined)
})
