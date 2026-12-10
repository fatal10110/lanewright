// `lw exec` hardening (#116): what an independent review of the first executors change found. The fake
// executor is the one of exec.test.ts plus the behaviors these tests need.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, alive, cliRunAsync, sleep, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const FAKE = `#!/bin/sh
mode=$1
task=$2
dir=$(dirname "$task")
echo "mode=$mode task=$task cwd=$(pwd)"
case "$(head -n 1 "$task")" in
  ok) echo done ;;
  hang) sleep 60 & echo $! > "$dir/child.pid"; wait ;;
  ignoreterm) trap '' TERM; sleep 60 & echo $! > "$dir/child.pid"; wait ;;
  bg) (sleep 2; echo late >> "$dir/late.txt") & echo $! > "$dir/bg.pid"; echo started ;;
  longline) head -c 20000 /dev/zero | tr '\\0' x; echo ;;
  utf8) i=0; while [ $i -lt 2000 ]; do printf '\\360\\237\\230\\200'; i=$((i+1)); done; echo ;;
  utf8lines) i=0; while [ $i -lt 400 ]; do printf 'caf\\303\\251 \\342\\202\\254 \\360\\237\\230\\200 line %s\\n' $i; i=$((i+1)); done ;;
  ansi) i=0; while [ $i -lt 600 ]; do printf '\\033[31mred\\033[0m '; i=$((i+1)); done; echo ;;
  env) env | sort > "$dir/env.txt" ;;
esac
`

class ExecCase extends Case {
  readonly proj: string
  readonly task: string

  constructor(t: TestContext, executors: Json = {}, toolDir = '') {
    super(t)
    const origin = join(this.tmp, 'origin.git')
    this.git(['init', '-q', '--bare', '-b', 'main', origin])
    this.proj = join(this.tmp, 'proj')
    this.git(['clone', '-q', origin, this.proj])
    writeFileSync(join(this.proj, 'README.md'), 'x\n')
    this.git(['add', 'README.md'], this.proj)
    this.git(['commit', '-q', '-m', 'init'], this.proj)
    this.git(['push', '-q', 'origin', 'HEAD:main'], this.proj)
    const fake = join(this.proj, toolDir, 'fake-ext.sh')
    mkdirSync(dirname(fake), { recursive: true })
    writeFileSync(fake, FAKE)
    chmodSync(fake, 0o755)
    writeJson(join(this.proj, '.lanewright', 'profile.json'), {
      repo: 'acme/widgets', paths: { ext: join(toolDir, 'fake-ext.sh') }, executors, laneModels: [],
    })
    const prof = this.cli(['profile', '--write'], { cwd: this.proj })
    this.env.LW_STATE = prof.state
    this.cli(['worktree', '--run', 'r', '--lane', 'a'])
    this.task = join(this.tmp, 'tasks', 'task.md')
    mkdirSync(dirname(this.task), { recursive: true })
  }

  args(extra: string[] = []): string[] {
    return ['exec', '--run', 'r', '--lane', 'a', '--executor', 'ext', '--mode', 'write', '--task-file', this.task, ...extra]
  }

  exec(task: string, extra: string[] = []): { o: Json, status: number | null, stdout: string } {
    writeFileSync(this.task, `${task}\n`)
    const r = this.raw(this.args(extra))
    return { o: r.stdout.trim() ? JSON.parse(r.stdout) : null, status: r.status, stdout: r.stdout }
  }
}

const EXT = { describe: 'a fake tool', run: '{{ext}} {{mode}} {{task_file}}' }

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(0.1)
  return !alive(pid)
}

test('lw exec: a long last line leaves a tail of its last bytes, not an empty one', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const { o } = c.exec('longline')
  assert.match(o.tail, /^x+$/)
  assert.ok(o.tail.length >= 4090 && o.tail.length <= 4096, String(o.tail.length))
})

test('lw exec: the tail of multi-byte output is whole characters within the cap', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const one = c.exec('utf8').o.tail as string
  assert.ok(one.length > 0)
  assert.doesNotMatch(one, /�/)
  assert.ok(Buffer.byteLength(one) <= 4096 && Buffer.byteLength(one) > 4090, String(Buffer.byteLength(one)))
  assert.equal(one, '\u{1F600}'.repeat([...one].length))
  const many = c.exec('utf8lines').o.tail as string
  assert.doesNotMatch(many, /�/)
  assert.equal(many.split('\n').length, 40)
  assert.match(many, /café € \u{1F600} line 399$/u)
  assert.ok(Buffer.byteLength(many) <= 4096)
})

test('lw exec: terminal escapes are stripped, so the JSON the agent gets stays near the cap', (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const { o, stdout } = c.exec('ansi')
  assert.ok(o.tail.length > 1000)
  assert.match(o.tail, /^[red ]+$/)
  assert.match(o.tail, /red red red/)
  assert.doesNotMatch(o.tail, /[\u0000-\u0008\u000b-\u001f\u007f]|\[31m/)
  assert.ok(Buffer.byteLength(stdout) < 4096 + 600, String(Buffer.byteLength(stdout)))
  assert.match(readFileSync(o.log, 'utf8'), /\u001b\[31mred/, 'the log keeps the raw output')
})

test('lw exec: the proxy and CA variables reach the child, other variables do not', (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, env: ['EXT_KEY'] } })
  const names = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE']
  for (const k of names) c.env[k] = `v-${k}`
  c.env.EXT_KEY = 'listed'
  c.env.SOME_TOKEN = 'unlisted-secret'
  assert.equal(c.exec('env').o.ok, true)
  const seen = readFileSync(join(dirname(c.task), 'env.txt'), 'utf8')
  for (const k of names) assert.match(seen, new RegExp(`^${k}=v-${k}$`, 'm'))
  assert.match(seen, /^EXT_KEY=listed$/m)
  assert.doesNotMatch(seen, /SOME_TOKEN|unlisted-secret/)
})

test('lw exec: a command the tool left in the background does not outlive a normal exit', async (t) => {
  const c = new ExecCase(t, { ext: EXT })
  const { o } = c.exec('bg')
  assert.deepEqual([o.ok, o.exit, o.timed_out], [true, 0, false])
  const pid = Number(readFileSync(join(dirname(c.task), 'bg.pid'), 'utf8'))
  assert.equal(await gone(pid), true, 'the backgrounded command is gone')
  await sleep(2.6)
  assert.equal(existsSync(join(dirname(c.task), 'late.txt')), false, 'it never wrote after the call returned')
})

test('lw exec: a path with a space in {{paths.<name>}} runs', (t) => {
  const c = new ExecCase(t, { ext: { run: '{{paths.ext}} {{mode}} {{task_file}}' } }, 'my tools')
  const { o } = c.exec('ok')
  assert.deepEqual([o.ok, o.exit], [true, 0], o.tail)
  assert.match(o.tail, /done$/)
  const prof = JSON.parse(readFileSync(join(c.env.LW_STATE as string, 'profile.json'), 'utf8'))
  assert.equal(prof.executors.ext.run, `'${c.proj}/my tools/fake-ext.sh' {{mode}} {{task_file}}`)
})

test('lw exec: after a timeout the call returns at once, not after a 5 s timer', (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, timeoutMin: 0.03 } })
  const t0 = Date.now()
  const { o } = c.exec('hang')
  const wall = Date.now() - t0
  assert.equal(o.timed_out, true)
  assert.ok(wall - o.secs * 1000 < 3500, `wall ${wall} ms, secs ${o.secs}`)
})

test('lw exec: a child that ignores SIGTERM is killed (SIGKILL) after the grace', async (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, timeoutMin: 0.03 } })
  const { o } = c.exec('ignoreterm')
  assert.deepEqual([o.ok, o.timed_out], [false, true])
  assert.ok(o.secs >= 6.5 && o.secs < 12, String(o.secs))
  const pid = Number(readFileSync(join(dirname(c.task), 'child.pid'), 'utf8'))
  assert.equal(await gone(pid), true, 'the grandchild is gone too')
})

test('lw exec: twelve concurrent calls at perLane 2 run exactly two and refuse ten', async (t) => {
  const c = new ExecCase(t, { ext: { ...EXT, perLane: 2 } })
  writeFileSync(c.task, 'ok\n')
  const runs = await Promise.all(Array.from({ length: 12 }, () => cliRunAsync(c.args(), { env: c.env })))
  const results = runs.map((r) => JSON.parse(r.stdout) as Json)
  assert.equal(results.filter((o) => o.ok === true).length, 2)
  assert.equal(results.filter((o) => o.refused === true).length, 10)
  const logs = [1, 2, 3].map((n) => existsSync(join(c.env.LW_STATE as string, 'r', 'lanes', 'a', 'exec', `${n}.log`)))
  assert.deepEqual(logs.filter(Boolean).length, 2, 'two logs: a refusal starts nothing')
})
