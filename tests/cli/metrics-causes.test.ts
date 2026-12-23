// `lw metrics`: the cause of a cache miss is the tool call the agent's own transcript shows before it
// (#160, #165), never another role's `lw` call.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (secs: number) => new Date(BASE + secs * 1000).toISOString()
const LW = 'node /p/cli/lw.mjs --state /s'
const RECV = `${LW} recv --run r1 --lane alpha --box impl --wait 270`

/** A tool call of the first response: a shell command (or the input-less tool `tool`), from second 1 to `end` (no result when absent). */
interface Call { command?: string, tool?: string, end?: number }

interface Spec { id: string, type?: string, label?: string, calls?: Call[], missAt?: number, write?: [number, number] }

/** One agent: a response at 0 making `calls`, their results, then a cache-write-heavy response at `missAt` (100 read, `write` 5-minute and 1-hour tokens written). */
function agent(dir: string, s: Spec): void {
  const [w5, w1] = s.write ?? [900, 0]
  const rec = (at: number, mid: string, content: Json[], read: number, five: number, hour: number) => {
    const u = { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: five + hour, cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour }, output_tokens: 10 }
    return { type: 'assistant', timestamp: iso(at), requestId: `req_${mid}`, message: { id: mid, model: 'model-a', role: 'assistant', content, usage: { ...u, iterations: [{ type: 'message', model: 'model-a', ...u }] } } }
  }
  const calls = s.calls ?? []
  const recs: Json[] = [{ type: 'user', timestamp: iso(-1), message: { role: 'user', content: 'lw --state /s --run r1' } }]
  recs.push(rec(0, `${s.id}a`, [{ type: 'text' }], 1000, 500, 0))
  calls.forEach((c, i) => recs.push(rec(1, `${s.id}a`, [{ type: 'tool_use', id: `${s.id}-${i}`, name: c.tool ?? 'Bash', input: c.command === undefined ? {} : { command: c.command } }], 1000, 500, 0)))
  calls.forEach((c, i) => {
    if (c.end !== undefined) recs.push({ type: 'user', timestamp: iso(c.end), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${s.id}-${i}`, content: 'ok' }] } })
  })
  recs.push(rec(s.missAt ?? 400, `${s.id}b`, [{ type: 'text' }], 100, w5, w1))
  writeFileSync(join(dir, `agent-${s.id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeJson(join(dir, `agent-${s.id}.meta.json`), { agentType: s.type ?? 'lanewright:lw-impl', description: s.label ?? 'impl:alpha', isBuiltIn: false })
}

function run(t: TestContext, agents: Spec[], profile: Json = {}, lines: Json[] = []): Json {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  mkdirSync(wf, { recursive: true })
  for (const s of agents) agent(wf, s)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', ...profile })
  mkdirSync(join(state, 'r1'), { recursive: true })
  if (lines.length > 0) writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  return c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session]).cache_miss_causes
}

test('a long own command is not charged to the recv another role of the lane was polling with', (t) => {
  const t0 = BASE / 1000
  const check = 'cd /w/alpha && npm ci && npm run check 2>&1 | tail -40'
  const r = run(t, [{ id: 'k1', calls: [{ command: check, end: 390 }] }], {}, [
    { ts: t0 + 380, cmd: 'recv', lane: 'alpha', role: 'review', took: 270, outcome: 'timeout', code: 0 },
  ])
  assert.deepEqual(r.by_cmd, {})
  assert.equal(r.unmatched, 0)
  assert.deepEqual(r.own_command, {
    misses: 1, wait_secs: 389, rewritten: 900,
    by_program: { npm: { misses: 1, wait_secs: 389, rewritten: 900 } },
    longest: [{ lane: 'alpha', role: 'impl', secs: 389, command: check }],
  })
})

test('an lw call of the agent is named by its subcommand, without an event log', (t) => {
  const r = run(t, [
    { id: 'k2', calls: [{ command: RECV, end: 390 }] },
    { id: 'k3', type: 'lanewright:lw-coord', label: 'coord', calls: [{ command: `cd /w && ${LW} take --run r1 --wait 270 2>&1 | tail -5`, end: 301 }] },
  ])
  assert.deepEqual(r.by_cmd, { recv: { misses: 1, wait_secs: 389, rewritten: 900 }, take: { misses: 1, wait_secs: 300, rewritten: 900 } })
  assert.equal(r.own_command.misses, 0)
  assert.equal(r.after_wait, 2)
  assert.equal(r.rewritten, 1800)
})

test('a command that runs more than lw, a script and a tool that is no shell count as own commands', (t) => {
  const long = `bash scripts/e2e.sh ${'x'.repeat(100)}`
  const r = run(t, [
    { id: 'k4', calls: [{ command: `npm test && ${LW} touched --run r1`, end: 351 }] },
    { id: 'k5', calls: [{ command: long, end: 381 }] },
    { id: 'k6', calls: [{ tool: 'WebFetch', end: 331 }] },
  ])
  assert.deepEqual(r.by_cmd, {})
  assert.deepEqual(Object.keys(r.own_command.by_program), ['WebFetch', 'npm', 'scripts/e2e.sh'])
  assert.deepEqual(r.own_command.longest.map((x: Json) => [x.secs, x.command]), [[380, long.slice(0, 80)], [350, `npm test && ${LW} touched --run r1`], [330, 'WebFetch']])
})

test('of several calls of one response the one whose result came last is the cause', (t) => {
  const r = run(t, [{ id: 'k7', calls: [{ command: 'make all', end: 350 }, { command: RECV, end: 200 }] }])
  assert.deepEqual(r.by_cmd, {})
  assert.equal(r.own_command.by_program.make.misses, 1)
})

test('rewritten tokens and their cost: write price minus read price, by the lifetime of the write', (t) => {
  // per million: read 0.1, 5-minute write 1.25, 1-hour write 2
  // recv: 1,000,000 five-minute + 2,000,000 one-hour = 1*(1.25-0.1) + 2*(2-0.1) = 4.95
  // make: 3,000,000 five-minute = 3*1.15 = 3.45; unmatched: 1,000,000 five-minute = 1.15; total 9.55
  const pricing = { 'model-a': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2 } }
  const r = run(t, [
    { id: 'k8', calls: [{ command: RECV, end: 390 }], write: [1_000_000, 2_000_000] },
    { id: 'k9', calls: [{ command: 'make all', end: 390 }], write: [3_000_000, 0] },
    { id: 'k10', write: [1_000_000, 0] },
  ], { pricing })
  assert.deepEqual([r.by_cmd.recv.rewritten, r.by_cmd.recv.cost], [3_000_000, 4.95])
  assert.deepEqual([r.own_command.rewritten, r.own_command.cost, r.own_command.by_program.make.cost], [3_000_000, 3.45, 3.45])
  assert.equal(r.unmatched, 1)
  assert.deepEqual([r.after_wait, r.rewritten, r.cost], [3, 7_000_000, 9.55])
})

test('a miss with no result of the previous response is unmatched', (t) => {
  const r = run(t, [{ id: 'k11', calls: [{ command: RECV }] }])
  assert.equal(r.unmatched, 1)
  assert.deepEqual(r.by_cmd, {})
})

test('a cache-write-heavy response that follows no wait counts as other', (t) => {
  const r = run(t, [{ id: 'k12', calls: [{ command: RECV, end: 5 }], missAt: 20 }])
  assert.equal(r.other, 1)
  assert.equal(r.after_wait, 0)
})
