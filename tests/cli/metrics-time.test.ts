// `lw metrics`: where a run's time goes (#173): minutes per stage, inside commands per role, and the
// commands the profile names.
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const T0 = BASE / 1000
const iso = (secs: number) => new Date(BASE + secs * 1000).toISOString()
const LW = 'node /p/cli/lw.mjs --state /s'

/** A shell call made at `at`, its result at `end` (none when absent). */
interface Call { command: string, at: number, end?: number }

interface Spec { id: string, type?: string, label?: string, calls: Call[] }

/** One agent: a response per call, each at its own time. */
function agent(dir: string, s: Spec): void {
  const recs: Json[] = [{ type: 'user', timestamp: iso(-1), message: { role: 'user', content: 'lw --state /s --run r1' } }]
  s.calls.forEach((c, i) => {
    const id = `${s.id}-${i}`
    recs.push({ type: 'assistant', timestamp: iso(c.at), message: { id, model: 'model-a', role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: c.command } }], usage: { input_tokens: 10, output_tokens: 10 } } })
    if (c.end !== undefined) recs.push({ type: 'user', timestamp: iso(c.end), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
  })
  writeFileSync(join(dir, `agent-${s.id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeJson(join(dir, `agent-${s.id}.meta.json`), { agentType: s.type ?? 'lanewright:lw-impl', description: s.label ?? 'impl:alpha', isBuiltIn: false })
}

interface World { profile?: Json, lines?: Json[], jobs?: { cmd: string, at: number, end?: number }[] }

function report(t: TestContext, agents: Spec[], w: World = {}): Json {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  mkdirSync(wf, { recursive: true })
  for (const s of agents) agent(wf, s)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', ...w.profile })
  mkdirSync(join(state, 'r1'), { recursive: true })
  if (w.lines) writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${w.lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  const jobs = join(state, 'r1', 'lanes', 'alpha', 'jobs')
  mkdirSync(jobs, { recursive: true })
  for (const [i, j] of (w.jobs ?? []).entries()) {
    writeJson(join(jobs, `${i + 1}.json`), { cmd: j.cmd, review: false, pid: 999999, started: null, ts: T0 + j.at })
    if (j.end !== undefined) {
      writeFileSync(join(jobs, `${i + 1}.rc`), '0\n')
      utimesSync(join(jobs, `${i + 1}.rc`), T0 + j.end, T0 + j.end)
    }
  }
  return c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session])
}

const state = (at: number, lane: string, keys: Json): Json => ({ ts: T0 + at, ev: 'state', lane, ...keys })

test('time inside commands per role: lw waits, job waits and the rest; a call with no result adds nothing', (t) => {
  const r = report(t, [
    { id: 'a', calls: [
      { command: `${LW} recv --run r1 --lane alpha --box impl --wait 270`, at: 0, end: 270 },
      { command: `cd /w && ${LW} job wait --run r1 --id alpha.1`, at: 300, end: 420 },
      { command: `npm test && ${LW} send --run r1`, at: 500, end: 530 },
      { command: 'npm test', at: 600 },
    ] },
    { id: 'b', type: 'lanewright:lw-coord', label: 'coord', calls: [{ command: `${LW} take --run r1`, at: 0, end: 60 }] },
  ])
  const roles = Object.fromEntries(r.roles.map((x: Json) => [x.role, x.command_minutes]))
  assert.deepEqual(roles.impl, { lw_wait: 4.5, job_wait: 2, other: 0.5 })
  assert.deepEqual(roles.coord, { lw_wait: 1, job_wait: 0, other: 0 })
  assert.deepEqual(r.total.command_minutes, { lw_wait: 5.5, job_wait: 2, other: 0.5 })
  assert.equal(r.metrics_commands, undefined)
  assert.equal(r.stage_minutes, undefined)
})

test('a named command: overlapping calls covered once, a call with no result and jobs counted, lw calls left out', (t) => {
  const r = report(t, [
    { id: 'a', calls: [
      { command: 'run-heavy test', at: 0, end: 120 },
      { command: `${LW} job start --run r1 --lane alpha -- run-heavy build`, at: 200, end: 201 },
      { command: 'run-heavy lint', at: 500 },
    ] },
    { id: 'b', label: 'impl:beta', calls: [{ command: 'cd /w && run-heavy test', at: 60, end: 180 }] },
  ], {
    profile: { metricsCommands: { heavy: 'run-heavy', none: '^nothing$', broken: '(' } },
    jobs: [{ cmd: 'run-heavy build', at: 200, end: 320 }, { cmd: 'run-heavy e2e', at: 400 }],
  })
  assert.deepEqual(r.metrics_commands, {
    heavy: { calls: 5, unfinished: 2, total_minutes: 6, covered_minutes: 5, overlap_minutes: 1 },
    none: { calls: 0, unfinished: 0, total_minutes: 0, covered_minutes: 0, overlap_minutes: 0 },
  })
})

test('minutes per stage of a resumed run: no time counts while a lane is ended, an open stage runs to the last line', (t) => {
  const r = report(t, [
    { id: 'a', calls: [{ command: 'ls', at: 0, end: 1 }] },
    { id: 'b', label: 'impl:alpha#2', calls: [{ command: 'ls', at: 2000, end: 2001 }] },
  ], {
    lines: [
      state(0, 'alpha', { stage: 'impl' }),
      state(600, 'alpha', { stage: 'review' }),
      state(900, 'alpha', { status: 'stopped' }),
      // the relaunch: the stage did not change, so only the status is logged
      state(2000, 'alpha', { status: 'active' }),
      state(2120, 'alpha', { stage: 'merge' }),
      state(2180, 'alpha', { status: 'merged' }),
      { ts: T0 + 2500, cmd: 'recv', lane: 'alpha', took: 1 },
      state(0, 'beta', { stage: 'impl' }),
      { ts: T0 + 300, cmd: 'recv', lane: 'beta', took: 1 },
    ],
  })
  assert.deepEqual(r.lanes[0].stage_minutes, { impl: 10, merge: 1, review: 7 })
  assert.deepEqual(r.stage_minutes, { impl: 15, merge: 1, review: 7 })
})
