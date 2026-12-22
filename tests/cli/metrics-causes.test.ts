// `lw metrics`: matching a cache miss to the `lw` call it waited on (#131), laneless agents included.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (secs: number) => new Date(BASE + secs * 1000).toISOString()
const t0 = BASE / 1000

/** One agent with a first response at 0 and a cache miss after a wait, at `missAt`. */
function agent(dir: string, id: string, type: string, description: string, missAt: number): void {
  mkdirSync(dir, { recursive: true })
  const rec = (at: number, mid: string, u: number[]) => ({
    type: 'assistant', timestamp: iso(at), requestId: `req_${mid}`,
    message: { id: mid, model: 'model-a', role: 'assistant', content: [{ type: 'text' }], usage: { input_tokens: u[0], cache_read_input_tokens: u[1], cache_creation_input_tokens: u[2], output_tokens: u[3], iterations: [{ type: 'message', model: 'model-a', input_tokens: u[0], cache_read_input_tokens: u[1], cache_creation_input_tokens: u[2], output_tokens: u[3] }] } },
  })
  const recs = [{ type: 'user', timestamp: iso(-1), message: { role: 'user', content: 'lw --state /s --run r1' } }, rec(0, `${id}a`, [1, 1000, 500, 10]), rec(missAt, `${id}b`, [1, 100, 900, 10])]
  writeFileSync(join(dir, `agent-${id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeJson(join(dir, `agent-${id}.meta.json`), { agentType: type, description, isBuiltIn: false })
}

function run(t: TestContext, agents: [string, string, string, number][], lines: Json[]): Json {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  for (const [id, type, description, missAt] of agents) agent(wf, id, type, description, missAt)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets' })
  mkdirSync(join(state, 'r1'), { recursive: true })
  writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  return c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session]).cache_miss_causes
}

test('a laneless agent miss is matched to a laneless call, its own role first', (t) => {
  const r = run(t, [['k1', 'lanewright:lw-coord', 'coord', 400]], [
    { ts: t0 + 100, cmd: 'watch', took: 50, outcome: 'ok', code: 0 },
    { ts: t0 + 300, cmd: 'take', role: 'coord', took: 200, outcome: 'ok', code: 0 },
    { ts: t0 + 350, cmd: 'recv', lane: 'alpha', role: 'impl', took: 9, outcome: 'ok', code: 0 },
  ])
  assert.deepEqual(r.by_cmd, { take: { misses: 1, wait_secs: 200 } })
  assert.equal(r.unmatched, 0)
  const w = run(t, [['k2', 'lanewright:lw-coord', 'coord', 400]], [{ ts: t0 + 380, cmd: 'watch', took: 80, outcome: 'ok', code: 0 }])
  assert.deepEqual(w.by_cmd, { watch: { misses: 1, wait_secs: 80 } })
})

test('a call that ended before the previous response is not matched: the miss is unmatched', (t) => {
  const r = run(t, [['k3', 'lanewright:lw-impl', 'impl:alpha', 400]], [{ ts: t0 - 5, cmd: 'recv', lane: 'alpha', role: 'impl', took: 270, outcome: 'timeout', code: 0 }, { ts: t0 + 450, cmd: 'recv', lane: 'alpha', role: 'impl', took: 1, outcome: 'ok', code: 0 }])
  assert.equal(r.after_wait, 1)
  assert.deepEqual(r.by_cmd, {})
  assert.equal(r.unmatched, 1)
})

test('a cache-write-heavy response that follows no wait counts as other', (t) => {
  const r = run(t, [['k4', 'lanewright:lw-impl', 'impl:alpha', 20]], [{ ts: t0 + 5, cmd: 'recv', lane: 'alpha', role: 'impl', took: 1, outcome: 'ok', code: 0 }])
  assert.equal(r.other, 1)
  assert.equal(r.after_wait, 0)
})
