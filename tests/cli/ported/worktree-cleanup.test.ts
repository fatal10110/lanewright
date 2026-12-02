// `lw worktree --remove` takes the lane's review and gate worktrees along.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, GIT_ENV, killAll, procsRunning, sleep, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

class CleanupCase extends Case {
  prof: Json = null

  constructor(t: TestContext) {
    super(t)
    Object.assign(this.env, GIT_ENV)
  }

  override git(args: string[], cwd?: string): string {
    return super.git(args, cwd, this.env)
  }

  /** A project with a local bare origin and one slow local gate. */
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
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', gates: [{ kind: 'local', name: 'slow', run: 'sleep 31' }] })
    this.prof = this.cli(['profile', '--write'], { cwd: proj })
    this.env.LW_STATE = this.prof.state
    this.addCleanup(() => killAll(procsRunning('sleep\x0031\x00', this.tmp)))
    return proj
  }

  worktrees(proj: string): string[] {
    return this.git(['worktree', 'list', '--porcelain'], proj).split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9))
  }
}

test('one --remove call removes the lane, review and gate worktrees and stops the running check', async (t) => {
  const c = new CleanupCase(t)
  const proj = c.project()
  const lane = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  c.git(['push', '-q', 'origin', 'HEAD:refs/heads/wf/a'], lane)
  const head = c.git(['rev-parse', 'HEAD'], lane)
  const review = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review']).worktree
  const gateWt = join(c.prof.worktrees, 'gate-a')
  assert.equal(c.cli(['gate', '--run', 'r', '--lane', 'a', '--head', head, '--gates', 'slow', '--wait', '0']).state, 'pending')
  for (const p of [lane, review, gateWt]) assert.ok(existsSync(join(p, '.git')), `${p} exists`)
  await sleep(0.3)
  assert.equal(procsRunning('sleep\x0031\x00', c.tmp).length, 1, 'the check runs in the gate worktree')
  assert.equal(c.worktrees(proj).length, 4)

  const r = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
  assert.equal(r.removed, lane)
  assert.deepEqual(r.worktrees, [lane, review, gateWt])
  for (const p of [lane, review, gateWt]) assert.ok(!existsSync(p), `${p} is gone`)
  assert.deepEqual(procsRunning('sleep\x0031\x00', c.tmp), [], 'the running check was stopped')
  assert.deepEqual(c.worktrees(proj), [proj], 'git knows only the main checkout')
  assert.equal(c.git(['branch', '--list', 'wf/a'], proj), '', 'the local branch is gone')
  // A second call finds nothing left and still succeeds.
  assert.deepEqual(c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove']).worktrees, [])
})

test('--review --remove removes only the review worktree', (t) => {
  const c = new CleanupCase(t)
  const proj = c.project()
  const lane = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  c.git(['push', '-q', 'origin', 'HEAD:refs/heads/wf/a'], lane)
  const review = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review']).worktree
  const r = c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review', '--remove'])
  assert.deepEqual(r.worktrees, [review])
  assert.ok(!existsSync(review))
  assert.ok(existsSync(lane))
  assert.equal(c.worktrees(proj).length, 2)
  assert.notEqual(c.git(['branch', '--list', 'wf/a'], proj), '', 'the branch stays')
})
