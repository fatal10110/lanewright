// head-check and the owner-approval gate on a commit that is not found, and head-check --pr.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, GIT_ENV, writeFakeGh, writeJson } from './ported/helpers.ts'

const MISSING = 'f'.repeat(40)

/** A lane worktree with one pushed commit, on a bare origin, beside a fake gh. */
function setup(t: TestContext) {
  const c = new Case(t)
  const fake = join(c.tmp, 'fakegh')
  mkdirSync(fake)
  const gh = join(c.tmp, 'gh.cjs')
  writeFakeGh(gh, { missing: '404' })
  Object.assign(c.env, { LW_GH: gh, FAKE_GH: fake, ...GIT_ENV })
  const git = (args: string[], cwd: string) => c.git(args, cwd, c.env)
  const origin = join(c.tmp, 'origin.git')
  git(['init', '-q', '--bare', '-b', 'main', origin], c.tmp)
  const proj = join(c.tmp, 'proj')
  git(['clone', '-q', origin, proj], c.tmp)
  const commit = (wt: string, name: string) => {
    writeFileSync(join(wt, name), `${name}\n`)
    git(['add', name], wt)
    git(['commit', '-q', '-m', name], wt)
    return git(['rev-parse', 'HEAD'], wt)
  }
  const base = commit(proj, 'a.txt')
  git(['push', '-q', 'origin', 'HEAD:main'], proj)
  writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', gates: [{ kind: 'owner-approval', name: 'owner' }] })
  c.env.LW_STATE = c.cli(['profile', '--write'], { cwd: proj }).state
  const wt = c.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
  const approved = commit(wt, 'b.txt')
  git(['push', '-q', 'origin', 'wf/a'], wt)
  const args = ['head-check', '--run', 'r', '--lane', 'a', '--approved']
  return { c, fake, base, approved, args }
}

test('head-check tells a commit that is not found from one that is not a descendant', (t) => {
  const { c, base, approved, args } = setup(t)
  const head = c.cli([...args, approved, '--head', MISSING])
  const appr = c.cli([...args, MISSING, '--head', approved])
  const older = c.cli([...args, approved, '--head', base])
  assert.deepEqual([head.ok, appr.ok, older.ok], [false, false, false])
  assert.deepEqual([head.unknown, appr.unknown, older.unknown], ['head', 'approved', undefined])
  assert.match(head.reason, /commit not found: the head .*check the SHA, or the fetch failed/)
  assert.match(appr.reason, /commit not found: the approved /)
  assert.match(older.reason, /is not an ancestor/)
})

test('head-check --pr reads the head from the PR and prints it', (t) => {
  const { c, fake, base, approved, args } = setup(t)
  const pull = (n: number, sha: string) => writeJson(join(fake, `repos_acme_widgets_pulls_${n}.json`), { head: { sha } })
  pull(7, approved)
  assert.deepEqual(c.cli([...args, approved, '--pr', '7']), { ok: true, same: true, head: approved })
  pull(8, MISSING)
  const r = c.cli([...args, approved, '--pr', '8'])
  assert.deepEqual([r.ok, r.unknown, r.head], [false, 'head', MISSING])
  pull(9, base)
  assert.equal(c.cli([...args, approved, '--pr', '9']).head, base)
  const failed = c.cli([...args, approved, '--pr', '10'])
  assert.match(failed.error, /404/)
  assert.equal(failed.ok, undefined)
  assert.notEqual(c.raw([...args, approved]).status, 0)
  assert.notEqual(c.raw([...args, approved, '--head', approved, '--pr', '7']).status, 0)
})

test('the owner gate on a commit that is not found: error for the head, awaiting_owner for the approval', (t) => {
  const { c, approved } = setup(t)
  const gate = (head: string) => c.cli(['gate', '--run', 'r', '--lane', 'a', '--pr', '7', '--head', head, '--gates', 'owner', '--wait', '0'])
  const approve = (head: string) => c.cli(['owner-approve', '--run', 'r', '--lane', 'a', '--pr', '7', '--head', head])
  approve(approved)
  const head = gate(MISSING)
  assert.deepEqual([head.state, head.gate, head.result.unknown], ['error', 'owner', 'head'])
  approve(MISSING)
  const appr = gate(approved)
  assert.deepEqual([appr.state, appr.result.unknown], ['awaiting_owner', 'approved'])
  assert.match(appr.result.notes, /commit not found/)
})
