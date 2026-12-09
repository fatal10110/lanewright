// The run event log (#90): profile `metrics` makes the CLI append one JSON line per call that has a
// --run, and one per change of a lane's status, stage, round or pr, to <state>/<run>/metrics.jsonl.
// Off, nothing is written and every output is the same.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const PROFILE = { repo: 'acme/widgets', root: '/nonexistent', helpers: { lookup: { describe: 'one exact fact' } } }

class MetricsCase extends Case {
  readonly state: string

  constructor(t: TestContext, profile: Record<string, unknown>) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(this.state)
    writeJson(join(this.state, 'profile.json'), { ...PROFILE, ...profile })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
  }

  get file(): string {
    return join(this.state, 'r', 'metrics.jsonl')
  }

  lines(): Json[] {
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json)
  }

  /** A lane's `lw` calls, in the order an implementation agent, a watcher and a helper make them; each result as printed. */
  drive(): string[] {
    const seen: string[] = []
    const lw = (args: string[], input?: string) => {
      const r = this.raw(['--state', this.state, ...args], { input })
      seen.push(`${r.status} ${r.stdout}${r.stderr}`)
      return r.stdout.trim() ? (JSON.parse(r.stdout) as Json) : null
    }
    lw(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'ready', '--data', '{"pr":5}', '--set', 'stage=review', '--set', 'pr=5', '--set', 'status=active'])
    lw(['recv', '--run', 'r', '--lane', 'a', '--box', 'review', '--peek'])
    lw(['recv', '--run', 'r', '--lane', 'a', '--box', 'review'])
    lw(['recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '0'])
    lw(['state', '--run', 'r', '--lane', 'a', '--set', 'round=1', '--set', 'notes=a secret note'])
    lw(['state', '--run', 'r', '--lane', 'a', '--set', 'round=1'])
    lw(['take', '--run', 'r', '--wait', '0'])
    const ask = lw(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', '-', '--nowait'], 'where is the secret question?')!
    lw(['take', '--run', 'r', '--wait', '1'])
    lw(['answer', '--run', 'r', '--id', ask.id], 'the secret answer')
    lw(['answer-wait', '--run', 'r', '--id', ask.id, '--wait', '1'])
    lw(['recv', '--run', 'r', '--lane', 'bad lane', '--box', 'impl'])
    lw(['state', '--run', 'r', '--lane', 'a', '--set', 'status=merged', '--set', 'stage=done'])
    lw(['status', '--run', 'r'])
    return seen
  }
}

/** A result without the clock and the random ids. */
const normalize = (s: string) => s.replace(/"(ts|updated|at|id|since|ts_[a-z]+)": [^,}\n]+/g, '"$1": 0').replace(/\b[0-9a-f]{12,}\b/g, 'ID')

test('metrics off (the default) writes nothing and prints the same as on', (t) => {
  const off = new MetricsCase(t, {})
  const on = new MetricsCase(t, { metrics: true })
  const a = off.drive()
  const b = on.drive()
  assert.deepEqual(a.map(normalize), b.map(normalize))
  assert.equal(existsSync(off.file), false)
  assert.ok(readdirSync(join(off.state, 'r')).every((n) => !n.includes('metrics')))
  assert.ok(on.lines().length > 10)
})

test('metrics: false in the profile is off too', (t) => {
  const c = new MetricsCase(t, { metrics: false })
  c.drive()
  assert.equal(existsSync(c.file), false)
})

test('a call line names the command, lane, role, wait, time and outcome', (t) => {
  const c = new MetricsCase(t, { metrics: true })
  c.drive()
  const calls = c.lines().filter((l) => l.ev === undefined)
  assert.deepEqual(calls.map((l) => l.cmd), ['send', 'recv', 'recv', 'recv', 'state', 'state', 'take', 'ask', 'take', 'answer', 'answer-wait', 'recv', 'state', 'status'])
  for (const l of calls) {
    assert.equal(typeof l.ts, 'number')
    assert.equal(typeof l.took, 'number')
    assert.ok(l.took >= 0)
    assert.equal(typeof l.code, 'number')
  }
  const [send, peek, impl, empty] = [calls[0]!, calls[1]!, calls[2]!, calls[3]!]
  assert.deepEqual({ lane: send.lane, role: send.role, kind: send.kind, outcome: send.outcome, code: send.code }, { lane: 'a', role: 'review', kind: 'ready', outcome: 'ok', code: 0 })
  assert.deepEqual({ lane: peek.lane, role: peek.role, peek: peek.peek, outcome: peek.outcome, wait: peek.wait }, { lane: 'a', role: 'review', peek: true, outcome: 'messages', wait: 0 })
  assert.equal(impl.outcome, 'messages')
  assert.equal(impl.peek, undefined)
  assert.deepEqual({ lane: empty.lane, role: empty.role, outcome: empty.outcome, wait: empty.wait }, { lane: 'a', role: 'impl', outcome: 'timeout', wait: 0 })
  const ask = calls[7]!
  assert.deepEqual({ lane: ask.lane, role: ask.role, outcome: ask.outcome }, { lane: 'a', role: 'impl', outcome: 'pending' })
  assert.equal(typeof ask.id, 'string')
  assert.equal(calls[9]!.id, ask.id)
  assert.equal(calls[10]!.id, ask.id)
  assert.equal(calls[10]!.wait, 1)
  assert.deepEqual({ role: calls[6]!.role, outcome: calls[6]!.outcome }, { role: 'helper', outcome: 'timeout' })
  assert.deepEqual({ outcome: calls[11]!.outcome, code: calls[11]!.code }, { outcome: 'error', code: 1 })
  assert.equal(calls[11]!.lane, undefined, 'a lane that is not a slug is not logged')
})

test('a state line has the changed status, stage, round and pr only', (t) => {
  const c = new MetricsCase(t, { metrics: true })
  c.drive()
  const events = c.lines().filter((l) => l.ev === 'state').map(({ ts, ...rest }) => (assert.equal(typeof ts, 'number'), rest))
  assert.deepEqual(events, [
    { ev: 'state', lane: 'a', status: 'active', stage: 'review', pr: 5 },
    { ev: 'state', lane: 'a', round: 1 },
    { ev: 'state', lane: 'a', status: 'merged', stage: 'done' },
  ])
})

test('the log holds names and ids, never text', (t) => {
  const c = new MetricsCase(t, { metrics: true })
  c.drive()
  const log = readFileSync(c.file, 'utf8')
  for (const secret of ['secret', 'where is']) assert.ok(!log.includes(secret), secret)
})

test('a run without a metrics call (no --run) writes no file, and a stopped recv is logged as stop', (t) => {
  const c = new MetricsCase(t, { metrics: true })
  c.cli(['--state', c.state, 'validate'], { check: false })
  assert.equal(existsSync(c.file), false)
  c.cli(['--state', c.state, 'stop', '--run', 'r'])
  c.cli(['--state', c.state, 'recv', '--run', 'r', '--lane', 'a', '--box', 'impl', '--wait', '5'])
  const last = c.lines().at(-1)!
  assert.deepEqual({ cmd: last.cmd, outcome: last.outcome }, { cmd: 'recv', outcome: 'stop' })
})

test('lw profile checks metrics is a boolean and leaves an unset one out', (t) => {
  const c = new MetricsCase(t, {})
  const proj = join(c.tmp, 'proj')
  mkdirSync(proj)
  c.git(['init', '-q', proj])
  for (const v of ['yes', 1, null]) {
    mkdirSync(join(proj, '.lanewright'), { recursive: true })
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', metrics: v })
    const r = c.cli(['profile'], { cwd: proj, check: false })
    if (v === null) assert.ok(!('errors' in r))
    else assert.deepEqual(r.errors, ['metrics must be true or false'], String(v))
  }
  for (const v of [true, false]) {
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets', metrics: v })
    assert.ok(!('errors' in c.cli(['profile'], { cwd: proj, check: false })), String(v))
  }
  writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/widgets' })
  assert.ok(!('metrics' in c.cli(['profile'], { cwd: proj, check: false })))
})
