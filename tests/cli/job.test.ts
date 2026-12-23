// `lw job start` / `lw job wait`: a long command runs detached and is collected in short waits.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { shellQuote } from '../../src/cli/proc.ts'
import { Case, alive, writeJson, type Json } from './ported/helpers.ts'

class JobCase extends Case {
  readonly proj: string
  readonly wt: string

  constructor(t: TestContext) {
    super(t, { LW_POLL: '0.1' })
    const bare = join(this.tmp, 'origin.git')
    this.proj = join(this.tmp, 'proj')
    this.git(['init', '-q', '--bare', '-b', 'main', bare])
    this.git(['clone', '-q', bare, this.proj])
    writeFileSync(join(this.proj, 'README.md'), 'x\n')
    this.git(['add', 'README.md'], this.proj)
    this.git(['commit', '-q', '-m', 'init'], this.proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], this.proj)
    mkdirSync(join(this.proj, '.lanewright'), { recursive: true })
    writeJson(join(this.proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets' })
    this.env.LW_STATE = this.cli(['profile', '--write'], { cwd: this.proj }).state
    this.wt = this.cli(['worktree', '--run', 'r', '--lane', 'a']).worktree
    this.addCleanup(() => { this.raw(['stop', '--run', 'r']) })
  }

  start(...command: string[]): Json {
    return this.cli(['job', 'start', '--run', 'r', '--lane', 'a', '--', ...command])
  }

  wait(id: string, secs: number): Json {
    return this.cli(['job', 'wait', '--run', 'r', '--id', id, '--wait', secs])
  }

  /** A command that writes its grandchild's pid to `name` and then runs until it is killed. */
  hang(name: string): string {
    return `sleep 600 & echo $! > ${shellQuote(join(this.tmp, name))}; wait`
  }

  async pidFrom(name: string): Promise<number> {
    const file = join(this.tmp, name)
    for (let i = 0; i < 100 && !(existsSync(file) && readFileSync(file, 'utf8').endsWith('\n')); i++) await sleep(50)
    return Number(readFileSync(file, 'utf8'))
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100)
  return !alive(pid)
}

test('a command that ends within one wait: exit code, ok and tail, run at the worktree root', (t) => {
  const c = new JobCase(t)
  const s = c.start('pwd; echo done')
  assert.deepEqual([s.ok, s.id], [true, 'a.1'])
  const w = c.wait(s.id, 20)
  assert.deepEqual([w.done, w.ok, w.exit, w.killed], [true, true, 0, undefined])
  assert.equal(w.tail, `${c.wt}\ndone`)
  assert.equal(readFileSync(w.log, 'utf8'), `${w.tail}\n`)
})

test('several words after -- are one command with those arguments', (t) => {
  const c = new JobCase(t)
  assert.equal(c.wait(c.start('printf', '[%s]', 'a b', '--wait').id, 20).tail, '[a b][--wait]')
})

test('a command that needs several waits is pending until it ends; a failure keeps its exit code', async (t) => {
  const c = new JobCase(t)
  const flag = join(c.tmp, 'flag')
  const { id } = c.start(`while [ ! -e ${shellQuote(flag)} ]; do sleep 0.1; done; echo oops >&2; exit 3`)
  for (let i = 0; i < 2; i++) {
    const w = c.wait(id, 1)
    assert.deepEqual([w.done, w.pending, w.ok], [false, true, undefined])
    await sleep(1000)
  }
  writeFileSync(flag, '')
  const w = c.wait(id, 20)
  assert.deepEqual([w.done, w.ok, w.exit, w.tail], [true, false, 3, 'oops'])
  assert.equal(c.wait(id, 20).exit, 3, 'a second wait reads the same result')
})

test('a killed command has no exit code and is failed, never passed', (t) => {
  const c = new JobCase(t)
  // The command kills its wrapper (its parent), so nothing writes an exit code.
  const w = c.wait(c.start('echo started; kill -9 $PPID').id, 20)
  assert.deepEqual([w.done, w.ok, w.exit, w.killed], [true, false, null, true])
  assert.match(w.error, /failed/)
})

test('a second start of a command that still runs is refused with that job; another command starts', async (t) => {
  const c = new JobCase(t)
  const cmd = c.hang('pid')
  const first = c.start(cmd)
  const again = c.raw(['job', 'start', '--run', 'r', '--lane', 'a', '--', cmd])
  const o = JSON.parse(again.stdout)
  assert.deepEqual([again.status, o.ok, o.refused, o.id], [1, false, true, first.id])
  assert.equal(c.start('echo other').id, 'a.2')
  // The review worktree is another place: the same command runs there beside it.
  c.git(['push', '-q', 'origin', 'HEAD:wf/a'], c.wt)
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--branch', 'wf/a', '--review'])
  const rev = c.cli(['job', 'start', '--run', 'r', '--lane', 'a', '--review', '--', cmd])
  assert.equal(rev.id, 'a.3')
  await c.pidFrom('pid')
})

test('start refuses without a worktree, in a stopping run and without a command', (t) => {
  const c = new JobCase(t)
  const no = JSON.parse(c.raw(['job', 'start', '--run', 'r', '--lane', 'b', '--', 'true']).stdout)
  assert.match(no.error, /no worktree/)
  assert.notEqual(c.raw(['job', 'start', '--run', 'r', '--lane', 'a']).status, 0)
  assert.notEqual(c.raw(['job', 'wait', '--run', 'r', '--id', 'a.9']).status, 0)
  c.cli(['stop', '--run', 'r'])
  const stopped = JSON.parse(c.raw(['job', 'start', '--run', 'r', '--lane', 'a', '--', 'true']).stdout)
  assert.deepEqual([stopped.refused, stopped.stop], [true, true])
})

test('stopping the run ends a job with its children; its wait reports a failure and stop', async (t) => {
  const c = new JobCase(t)
  const { id } = c.start(c.hang('pid'))
  const pid = await c.pidFrom('pid')
  c.cli(['stop', '--run', 'r'])
  assert.ok(await gone(pid), 'the grandchild is gone without any wait')
  const w = c.wait(id, 20)
  assert.deepEqual([w.done, w.ok, w.killed, w.stop], [true, false, true, true])
})

test('a lane that ends, or whose worktree is removed, ends its jobs', async (t) => {
  const c = new JobCase(t)
  c.start(c.hang('one'))
  const one = await c.pidFrom('one')
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=active'])
  assert.ok(alive(one), 'a lane still under way keeps its jobs')
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=failed'])
  assert.ok(await gone(one))
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'status=active'])
  c.start(c.hang('two'))
  const two = await c.pidFrom('two')
  c.cli(['worktree', '--run', 'r', '--lane', 'a', '--remove'])
  assert.ok(await gone(two))
})

test('a job does not inherit the ignored signals of a background shell job', (t) => {
  const c = new JobCase(t)
  const lw = [process.execPath, join(import.meta.dirname, '..', '..', 'cli', 'lw.mjs'), 'job', 'start', '--run', 'r', '--lane', 'a', '--',
    // perl keeps the dispositions it inherits (bash itself always ignores SIGQUIT).
    'for s in INT QUIT; do perl -e "kill q($s), \\$\\$; sleep 1; print qq(ignored\\n)"; echo $?; done']
  const r = spawnSync('bash', ['-c', `trap '' INT QUIT; exec ${lw.map(shellQuote).join(' ')}`], { env: c.env as NodeJS.ProcessEnv, encoding: 'utf8' })
  const w = c.wait(JSON.parse(r.stdout).id, 20)
  assert.doesNotMatch(w.tail, /^ignored$/m)
  assert.match(w.tail, /^130$/m)
  assert.match(w.tail, /^131$/m)
})

test('waits sent together share one budget; a wait after a pause gets the full time; a result is never held back', async (t) => {
  const c = new JobCase(t)
  const { id } = c.start(c.hang('pid'))
  const t0 = Date.now()
  const first = c.wait(id, 2)
  const second = c.wait(id, 2)
  const third = c.wait(id, 2)
  assert.ok(Date.now() - t0 < 3900, `three waits took ${Date.now() - t0} ms`)
  assert.equal(first.running, undefined)
  for (const w of [second, third]) {
    assert.deepEqual([w.pending, w.running], [true, true])
    assert.match(w.note, /next wait alone/)
  }
  // Another kind of wait by the same agent shares the budget; another agent's does not.
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '2']).running, true)
  assert.equal(c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--wait', '1']).running, undefined)
  // A mailbox watcher's --peek recv is outside the budget: it waits its full time and leaves the budget used up.
  const tp = Date.now()
  const peek = c.cli(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--peek', '--wait', '1'])
  assert.ok(Date.now() - tp >= 1000)
  assert.equal(peek.running, undefined)
  await sleep(1200)
  const t1 = Date.now()
  const later = c.wait(id, 2)
  assert.ok(Date.now() - t1 >= 2000)
  assert.equal(later.running, undefined)
  // The budget is used up, and the finished command still prints its result.
  const done = c.start('echo yes').id
  await sleep(500)
  c.env.LW_WAIT_GAP = '600'
  assert.deepEqual([c.wait(done, 2).tail, c.wait(id, 2).running], ['yes', true])
})
