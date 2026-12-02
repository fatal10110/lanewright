// Run adoption by the Node CLI (docs/history/refactor-plan.md, "Upgrade path"): a run the Python CLI
// started is served for its in-flight lanes and refuses new work until `lw resume` adopts it.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, CLI_PATH, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

const NODE_CLI = CLI_PATH !== null && CLI_PATH.endsWith('.mjs')
const PROFILE = { repo: 'acme/widgets', root: '/nonexistent', base: 'main', integrate: 'local' }
const PLAN = { integrate: 'local', lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] }
// The 0-byte lock files only the Python CLI leaves in a run directory.
const PYTHON_LOCKS = ['lanes/a/.state.lock', 'lanes/a/box/impl/.seq.lock', '.claim.lock', 'locks/.merge.lock']

class AdoptionCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(this.state)
    writeJson(join(this.state, 'profile.json'), { ...PROFILE, worktrees: join(this.tmp, 'wt') })
    Object.assign(this.env, { LW_STATE: this.state, LW_POLL: '0.05' })
  }

  /** A run directory as the session saves it: plan.json only, plus any leftover lock files. */
  newRun(run = 'r', locks: string[] = []): string {
    const rd = join(this.state, run)
    mkdirSync(rd)
    writeJson(join(rd, 'plan.json'), PLAN)
    for (const rel of locks) {
      mkdirSync(dirname(join(rd, rel)), { recursive: true })
      writeFileSync(join(rd, rel), '')
    }
    return rd
  }

  ok(...args: string[]): Json {
    const r = this.raw(args)
    assert.equal(r.status, 0, `${JSON.stringify(args)}: ${r.stderr}`)
    return r.stdout.trim() ? JSON.parse(r.stdout) : null
  }
}

function lockFiles(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.lock')).map((f) => basename(f)).sort()
}

const adoptionSkip = NODE_CLI ? false : 'run adoption is the Node CLI\'s (LW_CLI="node cli/lw.mjs")'

test('a new run is adopted silently', { skip: adoptionSkip }, (t) => {
  const c = new AdoptionCase(t)
  const rd = c.newRun()
  assert.deepEqual(c.ok('status', '--run', 'r'), { lines: [] })
  assert.ok(existsSync(join(rd, '.lw-runtime')), 'the first command on the run adopts it')
  assert.equal(c.ok('claim', '--run', 'r', '--worker', 'w1', '--wait', '0').lane, 'a')
  assert.deepEqual(c.ok('release-worker', '--run', 'r', '--worker', 'w1'), { released: ['a'] })
  assert.deepEqual(lockFiles(rd), [], 'the Node CLI leaves no Python-style lock file')
})

test('a python run refuses only new work until resume', { skip: adoptionSkip }, async (t) => {
  const c = new AdoptionCase(t)
  const message = (run: string) => `run started under the Python CLI: stop its workflows, then run lw resume --run ${run}\n`
  for (const [i, lock] of PYTHON_LOCKS.entries()) {
    const run = `p${i}`
    await t.test(`lock=${lock}`, () => {
      const rd = c.newRun(run, [lock])
      const refused = [
        ['release-worker', '--run', run, '--worker', 'w1'],
        ['claim', '--run', run, '--worker', 'w1', '--wait', '0'],
        ['claim', '--run', run, '--worker', 'w1', '--done', 'b=merged', '--wait', '0'],
        ['take', '--run', run, '--broker', 'merge', '--requeue', '--wait', '0'],
        ['worktree', '--run', run, '--lane', 'a'],
      ]
      for (const args of refused) {
        const r = c.raw(args)
        assert.deepEqual([r.status, r.stdout, r.stderr], [1, '', message(run)], JSON.stringify(args))
      }
      assert.equal(c.ok('state', '--run', run, '--lane', 'b').status, 'merged', 'a refused claim still records the lanes its worker finished')
      c.ok('send', '--run', run, '--lane', 'a', '--box', 'impl', '--kind', 'final', '--data', '{}')
      assert.deepEqual(c.ok('recv', '--run', run, '--lane', 'a', '--box', 'impl').messages.map((m: Json) => m.kind), ['final'])
      c.ok('state', '--run', run, '--lane', 'a', '--set', 'status=merged')
      c.ok('claim', '--run', run, '--worker', 'w1', '--done', 'a=merged', '--record-only')
      c.ok('take', '--run', run, '--broker', 'merge', '--wait', '0')
      c.ok('finish-track', '--run', run, '--track', 't1')
      c.ok('status', '--run', run)
      c.ok('stop', '--run', run, '--drain')
      assert.ok(!existsSync(join(rd, '.lw-runtime')), 'a Python-era run is never adopted silently')
      assert.deepEqual(c.ok('resume', '--run', run), { resumed: true, cleared: ['DRAIN'] })
      assert.ok(existsSync(join(rd, '.lw-runtime')), 'resume adopts the run')
      assert.deepEqual(c.ok('release-worker', '--run', run, '--worker', 'w1'), { released: [] })
      c.ok('take', '--run', run, '--broker', 'merge', '--requeue', '--wait', '0')
      assert.equal(c.ok('claim', '--run', run, '--worker', 'w1', '--wait', '0').done, true)
    })
  }
})
