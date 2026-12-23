// Profile earlyGates (#162): lw gate --early runs a lane's local gates in the background, per head,
// within the run's localGateSlots; the plain lw gate (the merge agent's) reuses the result.
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { alive, Case, GIT_ENV, read, readJson, sleep, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

class EarlyCase extends Case {
  prof: Json = null

  constructor(t: TestContext) {
    super(t)
    Object.assign(this.env, { LW_POLL: '0.05', ...GIT_ENV })
  }

  project(profile: Record<string, unknown>) {
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    const proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, proj])
    writeFileSync(join(proj, 'a.txt'), 'one\n')
    this.git(['add', 'a.txt'], proj)
    this.git(['commit', '-q', '-m', 'init'], proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], proj)
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', ...profile })
    this.prof = this.cli(['profile', '--write'], { cwd: proj })
    this.env.LW_STATE = this.prof.state
    // No background run or check outlives the test's directory.
    this.addCleanup(() => { for (const lane of ['a', 'b']) this.raw(['worktree', '--run', 'r', '--lane', lane, '--remove']) })
  }

  /** A lane worktree with one commit, pushed (the gate fetches the lane's branch). */
  lane(slug: string): { wt: string, head: string } {
    const wt = this.cli(['worktree', '--run', 'r', '--lane', slug]).worktree
    return { wt, head: this.push(wt, `${slug}.txt`) }
  }

  push(wt: string, name: string): string {
    writeFileSync(join(wt, name), name)
    this.git(['add', '-A'], wt)
    this.git(['commit', '-q', '-m', name], wt)
    this.git(['push', '-q', 'origin', 'HEAD'], wt)
    return this.git(['rev-parse', 'HEAD'], wt)
  }

  gate(lane: string, head: string, gates: string, ...more: string[]): Json {
    return this.cli(['gate', '--run', 'r', '--lane', lane, '--head', head, '--gates', gates, ...more])
  }

  file(lane: string, name: string): string {
    return join(this.prof.state, 'r', 'lanes', lane, 'gates', name)
  }

  /** A file the checks write beside the gate worktrees. */
  beside(name: string): string {
    return join(this.prof.worktrees, name)
  }

  async until(ok: () => boolean, what: string) {
    for (let i = 0; i < 200; i++) {
      if (ok()) return
      await sleep(0.1)
    }
    assert.fail(`timed out waiting for ${what}`)
  }
}

const lines = (p: string): string[] => (existsSync(p) ? read(p).trim().split('\n') : [])
const local = (name: string, run: string) => ({ kind: 'local', name, run })

test('one early call runs every local gate in the background; the merge step reuses the results', async (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, gates: [local('unit', 'echo unit >> ../runs; sleep 0.5'), local('e2e', 'echo e2e >> ../runs')] })
  const { head } = c.lane('a')
  const r = c.gate('a', head, 'unit,e2e', '--early')
  assert.deepEqual([r.state, r.early], ['pending', 'started'])
  await c.until(() => existsSync(c.file('a', `e2e-${head.slice(0, 12)}.json`)), 'both checks')
  assert.equal(c.gate('a', head, 'unit,e2e', '--wait', '10').state, 'pass')
  assert.deepEqual(lines(c.beside('runs')), ['unit', 'e2e'], 'neither check was started again')
})

test("a new head stops the older head's early check and starts its own", async (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, gates: [local('verify', 'if test -f slow; then sleep 3; echo old >> ../old; fi; echo run >> ../runs')] })
  const { wt } = c.lane('a')
  const ha = c.push(wt, 'slow')
  c.gate('a', ha, 'verify', '--early')
  const pidFile = c.file('a', `verify-${ha.slice(0, 12)}.pid`)
  await c.until(() => existsSync(pidFile), 'the first check')
  const pid = readJson(pidFile).pid
  assert.equal(c.gate('a', ha, 'verify', '--early').early, 'running', 'the same head is not started twice')
  c.git(['rm', '-q', 'slow'], wt)
  const hb = c.push(wt, 'fix')
  assert.equal(c.gate('a', hb, 'verify', '--early').early, 'started')
  assert.ok(!alive(pid), "the older head's check was stopped")
  assert.equal(c.gate('a', hb, 'verify', '--wait', '10').state, 'pass')
  assert.ok(!existsSync(c.beside('old')))
  assert.deepEqual(lines(c.beside('runs')), ['run'])
})

test("the merge step's new head ends an early run for the older one", async (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, gates: [local('verify', 'if test -f slow; then sleep 3; fi; echo run >> ../runs')] })
  const { wt } = c.lane('a')
  const ha = c.push(wt, 'slow')
  c.gate('a', ha, 'verify', '--early')
  await c.until(() => existsSync(c.file('a', `verify-${ha.slice(0, 12)}.pid`)), 'the first check')
  const driver = readJson(c.file('a', 'early.driver')).pid
  c.git(['rm', '-q', 'slow'], wt)
  const hb = c.push(wt, 'update')
  assert.equal(c.gate('a', hb, 'verify', '--wait', '10').state, 'pass')
  await c.until(() => !alive(driver), 'the early run to end')
  await sleep(0.3)
  assert.deepEqual(lines(c.beside('runs')), ['run'], 'the older head was not started again')
})

test('one slot: two lanes run one after the other, the waiting one reports queued', async (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, gates: [local('verify', 'n=$(basename "$PWD"); echo start $n >> ../log; sleep 1.5; echo end $n >> ../log')] })
  const a = c.lane('a')
  const b = c.lane('b')
  c.gate('a', a.head, 'verify', '--early')
  await c.until(() => lines(c.beside('log')).length === 1, "a's check")
  c.gate('b', b.head, 'verify', '--early')
  const r = c.gate('b', b.head, 'verify', '--wait', '0')
  assert.deepEqual([r.state, r.gates[0].queued], ['pending', 'verify'])
  // b's early run starts its check by itself once a's ends.
  await c.until(() => lines(c.beside('log')).length === 4, 'both checks')
  assert.deepEqual(lines(c.beside('log')), ['start gate-a', 'end gate-a', 'start gate-b', 'end gate-b'])
})

test('two slots run two lanes at once; removing a lane ends its early run', async (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, localGateSlots: 2, gates: [local('verify', 'echo start >> ../log; sleep 20')] })
  const a = c.lane('a')
  const b = c.lane('b')
  c.gate('a', a.head, 'verify', '--early')
  c.gate('b', b.head, 'verify', '--early')
  await c.until(() => lines(c.beside('log')).length === 2, 'both checks')
  const driver = readJson(c.file('a', 'early.driver')).pid
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
  assert.ok(!alive(driver))
})

test('a follow run that is not the recorded driver starts nothing and still prints one object', (t) => {
  const c = new EarlyCase(t)
  c.project({ earlyGates: true, gates: ['ci', local('verify', 'exit 1')] })
  const { head } = c.lane('a')
  assert.deepEqual(c.gate('a', head, 'verify', '--follow'), { state: 'pending', head, early: 'superseded' })
})

test('--early needs earlyGates and local gates', (t) => {
  const c = new EarlyCase(t)
  c.project({ gates: [local('verify', 'true')] })
  const r = c.raw(['gate', '--run', 'r', '--lane', 'a', '--head', 'abcdef0', '--gates', 'verify', '--early'])
  assert.ok(r.stderr.includes('--early needs profile earlyGates'), r.stderr)
})
