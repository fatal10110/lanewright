// Scratch directories (#193): one per lane and role (per request for a helper), made by the CLI and
// removed with the lane's worktrees.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'

function world(t: TestContext) {
  const c = new (class extends Case {})(t, { LW_POLL: '0.1' })
  const bare = join(c.tmp, 'origin.git')
  const proj = join(c.tmp, 'proj')
  c.git(['init', '-q', '--bare', '-b', 'main', bare])
  c.git(['clone', '-q', bare, proj])
  writeFileSync(join(proj, 'README.md'), 'x\n')
  c.git(['add', 'README.md'], proj)
  c.git(['commit', '-q', '-m', 'init'], proj)
  c.git(['push', '-q', 'origin', 'HEAD:main'], proj)
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', helpers: { look: { describe: 'x' } } })
  const state: string = c.cli(['profile', '--write'], { cwd: proj }).state
  c.env.LW_STATE = state
  const dir = (lane: string, name: string) => join(state, 'r', 'lanes', lane, 'scratch', name)
  return { c, dir }
}

test('two lanes that both write body.md end with two files; removing a lane\'s worktrees removes its own', (t) => {
  const { c, dir } = world(t)
  for (const lane of ['a', 'b']) {
    c.cli(['worktree', '--run', 'r', '--lane', lane])
    writeFileSync(join(dir(lane, 'impl'), 'body.md'), `${lane}\n`)
    assert.ok(existsSync(dir(lane, 'brief')))
  }
  assert.equal(readFileSync(join(dir('a', 'impl'), 'body.md'), 'utf8'), 'a\n')
  assert.equal(readFileSync(join(dir('b', 'impl'), 'body.md'), 'utf8'), 'b\n')

  c.git(['push', '-q', 'origin', 'HEAD:wf/a'], join(c.tmp, 'proj'))
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review'])
  writeFileSync(join(dir('a', 'review'), 'body.md'), 'review\n')
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--review', '--remove'])
  assert.ok(existsSync(join(dir('a', 'review'), 'body.md')), 'the review worktree going leaves the files')

  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
  assert.ok(!existsSync(join(dir('a', 'impl'), '..')))
  assert.ok(existsSync(join(dir('b', 'impl'), 'body.md')))
})

test('lw take makes the scratch directory of the agent that serves a request', (t) => {
  const { c, dir } = world(t)
  for (const broker of ['merge', 'helper']) c.cli(['take', '--run', 'r', '--broker', broker, '--wait', '0'])
  const merge = c.cli(['ask', '--run', 'r', '--from', 'a/review', '--type', 'merge', '--question', '{}', '--nowait']).id
  const look = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'look', '--question', 'q', '--nowait']).id
  assert.ok(merge && look)
  for (const broker of ['merge', 'helper']) c.cli(['take', '--run', 'r', '--broker', broker, '--wait', '0'])
  assert.ok(existsSync(dir('a', 'merge')))
  assert.ok(existsSync(dir('a', look)))
})
