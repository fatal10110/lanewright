// `lw exec` with a fake executor script (a shell script in the test's temp dir: the CLI names no tool).
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, alive, sleep, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

// What the fake does is named by the first line of the task file; its files go next to the task file.
const FAKE = `#!/bin/sh
mode=$1
task=$2
dir=$(dirname "$task")
echo "mode=$mode task=$task cwd=$(pwd)"
case "$(head -n 1 "$task")" in
  ok) echo done; echo made > made.txt ;;
  fail) echo oops >&2; exit 3 ;;
  hang) sleep 60 & echo $! > "$dir/child.pid"; wait ;;
  big) i=0; while [ $i -lt 3000 ]; do echo "line $i some output text to fill the log"; i=$((i+1)); done ;;
  longline) head -c 20000 /dev/zero | tr '\\0' x; echo ;;
  env) env | sort > "$dir/env.txt" ;;
esac
`

class ExecCase extends Case {
  readonly proj: string
  readonly task: string

  constructor(t: TestContext, executors: Json = {}, laneModels: Json[] = []) {
    super(t)
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    this.proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, this.proj])
    writeFileSync(join(this.proj, 'README.md'), 'x\n')
    this.git(['add', 'README.md'], this.proj)
    this.git(['commit', '-q', '-m', 'init'], this.proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], this.proj)
    const fake = join(this.proj, 'fake-ext.sh')
    writeFileSync(fake, FAKE)
    chmodSync(fake, 0o755)
    writeJson(join(this.proj, '.lanewright', 'profile.json'), {
      repo: 'acme/widgets', paths: { ext: 'fake-ext.sh' }, executors, laneModels,
    })
    const prof = this.cli(['profile', '--write'], { cwd: this.proj })
    this.env.LW_STATE = prof.state
    this.cli(['worktree', '--run', 'r', '--lane', 'a'])
    this.task = join(this.tmp, 'tasks', 'task.md')
    mkdirSync(dirname(this.task), { recursive: true })
  }

  /** Write the task file and call `lw exec` for lane a; the parsed output and the exit status. */
  exec(task: string, extra: string[] = [], executor = 'ext', mode = 'write'): { o: Json, status: number | null } {
    writeFileSync(this.task, `${task}\n`)
    const r = this.raw(['exec', '--run', 'r', '--lane', 'a', '--executor', executor, '--mode', mode, '--task-file', this.task, ...extra])
    return { o: r.stdout.trim() ? JSON.parse(r.stdout) : null, status: r.status }
  }
}

const EXT = { describe: 'a fake tool', run: '{{ext}} {{mode}} {{task_file}}' }

test('lw exec runs the template in the lane worktree and reports the result', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const { o, status } = c.exec('ok')
  const wt = join(c.proj + '-worktrees', 'wf-a')
  assert.equal(status, 0)
  assert.deepEqual([o.ok, o.exit, o.signal, o.timed_out, o.calls, o.limit, o.changed], [true, 0, null, false, 1, null, 1])
  assert.equal(o.log, join(c.env.LW_STATE as string, 'r', 'lanes', 'a', 'exec', '1.log'))
  assert.match(o.tail, new RegExp(`mode=write task=${c.task} cwd=${wt}\\ndone$`))
  assert.equal(readFileSync(join(wt, 'made.txt'), 'utf8'), 'made\n')
  assert.equal(readFileSync(o.log, 'utf8'), `${o.tail}\n`)
  assert.equal(c.exec('ok').o.log.endsWith('2.log'), true, 'the log number rises per call')
})

test('lw exec: {{paths.<name>}} in a run template is resolved by lw profile', (t) => {
  const c = new ExecCase(t, { ext: { run: '{{paths.ext}} {{mode}} {{task_file}}' } })
  assert.equal(c.exec('ok').o.ok, true)
  const prof = JSON.parse(readFileSync(join(c.env.LW_STATE as string, 'profile.json'), 'utf8'))
  assert.equal(prof.executors.ext.run, `${c.proj}/fake-ext.sh {{mode}} {{task_file}}`)
})

test('lw exec: a non-zero exit is a result, not a refusal', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const { o, status } = c.exec('fail')
  assert.equal(status, 0)
  assert.deepEqual([o.ok, o.exit, o.signal, o.timed_out], [false, 3, null, false])
  assert.match(o.tail, /oops$/, 'stderr is in the log too')
})

test('lw exec: a timeout kills the whole process group', async (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, timeoutMin: 0.03 } })
  const t0 = Date.now()
  const { o } = c.exec('hang')
  assert.ok(Date.now() - t0 < 20_000)
  assert.deepEqual([o.ok, o.timed_out], [false, true])
  assert.ok(o.secs >= 1.7, String(o.secs))
  const pid = Number(readFileSync(join(dirname(c.task), 'child.pid'), 'utf8'))
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100)
  assert.equal(alive(pid), false, 'the grandchild the executor started is gone')
})

test('lw exec: the tail is capped, the log holds everything', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const big = c.exec('big').o
  assert.equal(big.tail.split('\n').length, 40)
  assert.match(big.tail, /line 2999 some output text to fill the log$/)
  assert.equal(readFileSync(big.log, 'utf8').split('\n').length, 3002, 'the header line, 3000 lines and the final newline')
  const long = c.exec('longline').o
  assert.ok(Buffer.byteLength(long.tail) <= 4096, String(Buffer.byteLength(long.tail)))
  assert.ok(readFileSync(long.log, 'utf8').length > 20000)
})

test('lw exec refuses past perLane, and a refusal uses no call', (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, perLane: 2 }, other: { run: 'true' } })
  assert.equal(c.exec('ok').o.calls, 1)
  const second = c.exec('ok').o
  assert.deepEqual([second.ok, second.calls, second.limit], [true, 2, 2])
  const third = c.exec('ok')
  assert.equal(third.status, 1)
  assert.deepEqual([third.o.ok, third.o.refused, third.o.calls, third.o.limit], [false, true, 2, 2])
  assert.match(third.o.error, /limit of 2 call/)
  assert.equal(existsSync(join(dirname(second.log), '3.log')), false, 'no process started, no log')
  assert.equal(c.exec('ok').o.refused, true, 'still refused')
  assert.equal(c.exec('ok', [], 'other', 'read').o.calls, 1, 'the limit is per executor')
})

test('lw exec refuses an unknown executor and an unknown mode, starting nothing', (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, modes: ['write', 'read'] }, plain: { run: 'echo {{mode}}' } })
  const unknown = c.exec('ok', [], 'nope')
  assert.deepEqual([unknown.status, unknown.o.refused, unknown.o.executors], [1, true, ['ext', 'plain']])
  const bad = c.exec('ok', [], 'ext', 'delete')
  assert.deepEqual([bad.status, bad.o.refused, bad.o.modes], [1, true, ['write', 'read']])
  assert.equal(c.exec('ok', [], 'plain', 'read').o.tail, 'read', 'modes omitted: write and read')
  assert.equal(c.exec('ok', [], 'plain', 'delete').o.refused, true)
  assert.equal(c.exec('ok', [], 'toString').o.refused, true, 'only the profile\'s own names')
  assert.equal(existsSync(join(c.env.LW_STATE as string, 'r', 'lanes', 'a', 'exec', '1.log')), true, 'only the plain call ran')
  assert.equal(existsSync(join(c.env.LW_STATE as string, 'r', 'lanes', 'a', 'exec', '2.log')), false)
})

test('lw exec refuses a missing task file, a lane without a worktree and a stopping run', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const args = ['exec', '--run', 'r', '--executor', 'ext', '--mode', 'write', '--task-file', c.task]
  const missing = JSON.parse(c.raw([...args, '--lane', 'a']).stdout)
  assert.match(missing.error, /task file .* does not exist/)
  writeFileSync(c.task, 'ok\n')
  const noWt = JSON.parse(c.raw([...args, '--lane', 'ghost']).stdout)
  assert.match(noWt.error, /has no worktree/)
  c.cli(['stop', '--run', 'r'])
  const stopping = JSON.parse(c.raw([...args, '--lane', 'a']).stdout)
  assert.deepEqual([stopping.refused, stopping.stop], [true, true])
  assert.match(stopping.error, /stopping/)
  assert.equal(existsSync(join(c.env.LW_STATE as string, 'r', 'lanes', 'a', 'exec')), false)
})

test('lw exec: the child gets the listed env names and the base environment only', (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, env: ['EXT_KEY'] } })
  c.env.EXT_KEY = 'listed-value'
  c.env.OTHER_SECRET = 'unlisted-value'
  assert.equal(c.exec('env').o.ok, true)
  const seen = readFileSync(join(dirname(c.task), 'env.txt'), 'utf8')
  assert.match(seen, /^EXT_KEY=listed-value$/m)
  assert.match(seen, /^PATH=/m)
  assert.doesNotMatch(seen, /OTHER_SECRET|unlisted-value|LW_STATE/)
})

test('lw exec resolves a relative task file against the caller\'s directory and fills the run placeholders', (t) => {
  const c = new ExecCase(t, { ext: { run: 'echo "$0" {{root}} {{base}} {{run}} {{worktree}} {{lane_dir}} {{unknown}}; {{lw}} state --run {{run}} --lane a > /dev/null' } })
  writeFileSync(c.task, 'ok\n')
  const r = c.raw(['exec', '--run', 'r', '--lane', 'a', '--executor', 'ext', '--mode', 'read', '--task-file', 'task.md'], { cwd: dirname(c.task) })
  const o = JSON.parse(r.stdout)
  const state = c.env.LW_STATE as string
  assert.equal(o.ok, true)
  assert.match(o.tail, new RegExp(`${c.proj} main r ${c.proj}-worktrees/wf-a ${state}/r/lanes/a \\{\\{unknown\\}\\}$`))
})
