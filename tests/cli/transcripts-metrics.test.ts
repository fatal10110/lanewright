// `lw metrics` (#91): the per-role report from agent transcripts, on small fixture transcripts.
//
// The fixture, run r1 (weights: input 1, cache read 0.1, cache write 1.25, output 5), hand counted:
//   agent A (impl, lane alpha), model-a, four responses; the first and third are each written as two
//   records with the same id and usage (counted once). Responses as in/read/write/out (thinking):
//     m1  2 / 1000 /  500 / 100 (30)   context 1502   2 + 100 + 625 + 500    = 1227
//     m2  1 / 1500 /  100 /  50 (0)    context 1601   1 + 150 + 125 + 250    =  526
//     m3  3 /  100 /  900 /  20 (5)    context 902    3 + 10 + 1125 + 100    = 1238  (410 s after m2: a wait) plus an
//                                                      advisor call on model-b (1000 in, 200 out: 1000 + 1000 = 2000, not
//                                                      in the top level usage). As in a real record, the top level usage
//                                                      is the sum of two `message` iterations, 1/0/100/10 (context 101) and
//                                                      2/100/800/10 (context 902): the response's context is the last one
//                                                      (902, not 1003); the first wrote 100 > 50.5: a miss
//     m4  1 / 2000 /   10 /  10 (0)    context 2011   1 + 200 + 12.5 + 50   =  263.5 (350 s after m3: a wait, no miss)
//   agent B (review, lane alpha), model-b: 5 / 2000 / 0 / 40 = 405 and 2 / 3000 / 0 / 10 = 352.
//   Context per turn (1502 + 1601 + 902 + 2011) / 4 = 1504; max context 2011.
//   A = 3254.5 + 2000 = 5254.5, B = 757, total 6011.5; impl share 0.8741.
//   Left out of r1: an agent of run r10 and one of r2, one without a run id (a probe).
//   Run r2 has one agent: 10 in, 10 out = 60.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { resolveProfile } from '../../src/cli/profile.ts'
import { LANE_LABEL_PREFIXES } from '../../src/cli/metrics-report.ts'
import { buildConfig } from '../../src/engine/context.ts'
import { deliverPrompt, helperPrompt } from '../../src/engine/prompts/broker.ts'
import { SHAPES } from './golden-prompts.ts'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (secs: number) => new Date(BASE + secs * 1000).toISOString()

type Usage = [number, number, number, number]
interface Spec { id: string, at: number, model: string, usage: Usage, thinking?: number, advisor?: [Usage, Usage], twice?: boolean }

function usage(s: Spec): Json {
  const [input, read, write, output] = s.usage
  const u: Json = { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output, output_tokens_details: { thinking_tokens: s.thinking ?? 0 } }
  const msg = (v: Usage) => ({ type: 'message', model: s.model, input_tokens: v[0], cache_read_input_tokens: v[1], cache_creation_input_tokens: v[2], output_tokens: v[3] })
  u.iterations = s.advisor
    ? [msg(s.advisor[0]), { type: 'advisor_message', model: 'model-b', input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, msg(s.advisor[1])]
    : [msg(s.usage)]
  return u
}

/** One agent's transcript: the harness wrapper, the prompt, the responses (a repeated record for `twice`) and a tool result. */
function agent(dir: string, id: string, meta: Json | null, prompt: string, responses: Spec[]): void {
  mkdirSync(dir, { recursive: true })
  const recs: Json[] = [
    { type: 'user', timestamp: iso(-60), message: { role: 'user', content: 'wrapper' } },
    { type: 'user', timestamp: iso(-59), message: { role: 'user', content: prompt } },
  ]
  for (const s of responses) {
    const rec = (offset: number, block: string) => ({
      type: 'assistant', timestamp: iso(s.at + offset), requestId: `req_${s.id}`,
      message: { id: s.id, model: s.model, role: 'assistant', content: [{ type: block }], usage: usage(s) },
    })
    recs.push(rec(0, 'thinking'))
    if (s.twice) recs.push(rec(0.4, 'tool_use'))
    recs.push({ type: 'user', timestamp: iso(s.at + 1), message: { role: 'user', content: [{ type: 'tool_result', content: 'see --run r99' }] } })
  }
  writeFileSync(join(dir, `agent-${id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\nnot json\n`)
  if (meta) writeJson(join(dir, `agent-${id}.meta.json`), meta)
}

const meta = (agentType: string, description: string): Json => ({ agentType, description, isBuiltIn: false })

/** The fixture transcripts under <tmp>/session/subagents/workflows/wf_1; returns the session dir. */
function fixture(tmp: string): string {
  const session = join(tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  agent(wf, 'a1', meta('lanewright:lw-impl', 'impl:alpha#1'), 'Run: lw --state /s --run r1 recv\nlanes/alpha', [
    { id: 'm1', at: 0, model: 'model-a', usage: [2, 1000, 500, 100], thinking: 30, twice: true },
    { id: 'm2', at: 10, model: 'model-a', usage: [1, 1500, 100, 50] },
    { id: 'm3', at: 420, model: 'model-a', usage: [3, 100, 900, 20], thinking: 5, advisor: [[1, 0, 100, 10], [2, 100, 800, 10]], twice: true },
    { id: 'm4', at: 770, model: 'model-a', usage: [1, 2000, 10, 10] },
  ])
  agent(wf, 'b1', meta('lanewright:lw-review', 'review:alpha'), 'lw --state /s --run r1 --lane alpha', [
    { id: 'b1', at: 430, model: 'model-b', usage: [5, 2000, 0, 40] },
    { id: 'b2', at: 435, model: 'model-b', usage: [2, 3000, 0, 10] },
  ])
  agent(wf, 'c1', meta('lanewright:lw-impl', 'impl:beta'), 'lw --state /s --run r2 --lane beta', [{ id: 'c1', at: 0, model: 'model-a', usage: [10, 0, 0, 10] }])
  agent(wf, 'e1', meta('lanewright:lw-impl', 'impl:gamma'), 'lw --state /s --run r10 --lane gamma', [{ id: 'e1', at: 0, model: 'model-a', usage: [99, 0, 0, 99] }])
  agent(wf, 'p1', meta('lanewright:lw-probe', 'probe:merge'), 'check that you can start', [{ id: 'p1', at: 0, model: 'model-a', usage: [99, 0, 0, 99] }])
  writeFileSync(join(wf, 'journal.jsonl'), `${JSON.stringify({ type: 'launched', key: 'k' })}\n`)
  writeFileSync(join(session, 'main.jsonl'), `${JSON.stringify({ type: 'assistant', message: { id: 'x', usage: { output_tokens: 1e6 } } })}\n`)
  return session
}

function setup(t: TestContext): { c: Case, session: string } {
  const c = new Case(t)
  delete c.env.LW_STATE
  return { c, session: fixture(c.tmp) }
}

const role = (r: Json, name: string): Json => r.roles.find((x: Json) => x.role === name)

test('the table of a fixture run matches the hand count, each response once', (t) => {
  const { c, session } = setup(t)
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', session])
  assert.equal(r.files, 5)
  assert.equal(r.agents, 2)
  assert.deepEqual(r.skipped, { other_runs: 2, no_run: 1 })
  assert.equal(r.responses, 6)
  assert.deepEqual(r.weights, { input: 1, cache_read: 0.1, cache_write: 1.25, cache_write_1h: 2, output: 5 })
  assert.equal(r.total.weighted, 6011.5)
  assert.deepEqual(r.roles.map((x: Json) => x.role), ['impl', 'review'])
  const impl = role(r, 'impl')
  assert.equal(impl.agents, 1)
  assert.equal(impl.turns, 4)
  assert.equal(impl.context_per_turn, 1504)
  assert.equal(impl.max_context, 2011)
  assert.deepEqual([impl.input, impl.cache_read, impl.cache_write, impl.output], [7, 4600, 1510, 180])
  assert.equal(impl.thinking, 35)
  assert.equal(impl.weighted, 5254.5)
  assert.equal(impl.share, 0.8741)
  assert.equal(impl.after_wait, 2)
  assert.equal(impl.cache_misses, 1)
  assert.deepEqual(impl.advisor, { calls: 1, input: 1000, output: 200, weighted: 2000 })
  assert.deepEqual(impl.models, ['model-a'])
  const review = role(r, 'review')
  assert.equal(review.turns, 2)
  assert.equal(review.weighted, 757)
  assert.equal(review.share, 0.1259)
  assert.equal(review.after_wait, 0)
  assert.deepEqual(r.lanes.map((x: Json) => [x.lane, x.weighted]), [['alpha', 6011.5]])
  // the advisor call is counted under its own model; no prices, no cost, no events
  const b = r.models.find((x: Json) => x.model === 'model-b')
  assert.equal(b.advisor_calls, 1)
  assert.deepEqual([b.responses, b.input, b.cache_read, b.output, b.weighted], [2, 1007, 5000, 250, 2757])
  assert.equal(JSON.stringify({ ...r, pricing_hint: undefined, share_basis: undefined }).includes('cost'), false)
  assert.equal(r.events, undefined)
})

test('weights and the wait gap can be set', (t) => {
  const { c, session } = setup(t)
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', session, '--w-input', '0', '--w-cache-read', '0', '--w-cache-write', '0', '--w-output', '1', '--gap', '400'])
  assert.equal(r.total.weighted, 180 + 200 + 50)
  assert.equal(role(r, 'impl').after_wait, 1)
  assert.equal(role(r, 'impl').cache_misses, 1)
  const bad = c.raw(['metrics', '--run', 'r1', '--transcripts', session, '--w-output', '-1'])
  assert.equal(bad.status, 1)
})

test('--transcripts takes a workflow dir; an unknown run is an empty report; a missing dir is an error', (t) => {
  const { c, session } = setup(t)
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', join(session, 'subagents', 'workflows', 'wf_1')])
  assert.equal(r.total.weighted, 6011.5)
  const none = c.cli(['metrics', '--run', 'r5', '--transcripts', session])
  assert.deepEqual([none.agents, none.responses, none.total.weighted, none.roles], [0, 0, 0, []])
  assert.equal(c.raw(['metrics', '--run', 'r1', '--transcripts', join(c.tmp, 'nope')]).status, 1)
})

test('--compare reports a second run and the differences', (t) => {
  const { c, session } = setup(t)
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', session, '--compare', 'r2'])
  assert.equal(r.compare.run, 'r2')
  assert.equal(r.compare.total.weighted, 60)
  assert.equal(r.compare.delta.total.weighted, 60 - 6011.5)
  assert.deepEqual(r.compare.delta.roles.map((x: Json) => [x.role, x.weighted, x.turns]), [['impl', 60 - 5254.5, -3], ['review', -757, -2]])
  // a second directory for the second run
  const other = join(c.tmp, 'other')
  agent(other, 'z1', meta('lanewright:lw-impl', 'impl:beta'), 'lw --state /s --run r7', [{ id: 'z1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  const r2 = c.cli(['metrics', '--run', 'r1', '--transcripts', session, '--compare', 'r7', '--compare-transcripts', other])
  assert.equal(r2.compare.total.weighted, 6)
})

test('pricing in the profile adds costs; without it there are none', (t) => {
  const { c, session } = setup(t)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', pricing: { 'model-a': { input: 30, output: 150, cacheRead: 3 } } })
  const r = c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session])
  // model-a, per million: 7 in at 30, 4600 read at 3, 1510 write at 37.5, 180 out at 150
  assert.equal(role(r, 'impl').cost, 0.0976)
  assert.equal(role(r, 'review').cost, 0)
  assert.deepEqual(r.unpriced_models, ['model-b'])
  assert.equal(r.models.find((x: Json) => x.model === 'model-a').cost, 0.0976)
})

test('the event log joins: tokens per stage and round of a lane, calls per command; none is no error', (t) => {
  const { c, session } = setup(t)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets' })
  assert.equal(c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session]).events, undefined)
  const t0 = BASE / 1000
  const lines: Json[] = [
    { ts: t0 - 5, ev: 'state', lane: 'alpha', status: 'active', stage: 'impl' },
    { ts: t0 + 400, ev: 'state', lane: 'alpha', stage: 'review', round: 1 },
    { ts: t0 + 1, cmd: 'recv', lane: 'alpha', took: 10, outcome: 'timeout', code: 0 },
    { ts: t0 + 2, cmd: 'recv', lane: 'alpha', took: 12.5, outcome: 'messages', code: 0 },
    { ts: t0 + 3, cmd: 'send', lane: 'alpha', took: 0.1, outcome: 'ok', code: 0 },
  ]
  mkdirSync(join(state, 'r1'), { recursive: true })
  writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  const r = c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session])
  const alpha = r.lanes[0]
  assert.deepEqual(alpha.by_stage, { impl: 1753, review: 4258.5 })
  assert.deepEqual(alpha.by_round, { '-': 1753, 1: 4258.5 })
  assert.deepEqual(r.events, { calls: 3, state_changes: 2, by_cmd: { recv: { calls: 2, took: 22.5, timeouts: 1 }, send: { calls: 1, took: 0.1, timeouts: 0 } } })
  // read-only: the report wrote nothing into the state dir
  assert.equal(c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session]).events.calls, 3)
})

test('lw profile checks the pricing field and keeps it in the resolved profile', (t) => {
  const c = new Case(t)
  let n = 0
  const errors = (pricing: unknown) => {
    const proj = join(c.tmp, `p${++n}`)
    mkdirSync(join(proj, '.git'), { recursive: true })
    writeJson(join(proj, '.lanewright', 'profile.json'), { repo: 'acme/app', pricing })
    return resolveProfile('.lanewright/profile.json', '/cli', proj)
  }
  const ok = errors({ 'model-a': { input: 3, output: 15, cacheRead: 0.3 } })
  assert.deepEqual(ok[1], [])
  assert.deepEqual(ok[0].pricing, { 'model-a': { input: 3, output: 15, cacheRead: 0.3 } })
  const want = 'pricing maps a model name to its prices per million tokens: {"input": n, "output": n, "cacheRead": n} and optionally "cacheWrite" (5-minute cache write, default 1.25 times input) and "cacheWrite1h" (1-hour cache write, default "cacheWrite" when set, else 2 times input), numbers of at least 0'
  for (const bad of [[], { 'model-a': 3 }, { 'model-a': { input: 3 } }, { 'model-a': { input: 3, output: 15 } }, { 'model-a': { input: -1, output: 1 } }, { 'model-a': { input: '3', output: 1 } }, { 'model-a': { input: 3, output: 1, extra: 1 } }]) {
    assert.deepEqual(errors(bad)[1], [want])
  }
})

test('only lane, helper and lane-request delivery labels name a lane; helper and deliver agents count for their run; with an event log every lane has by_stage and by_round', (t) => {
  const { c, session } = setup(t)
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  agent(wf, 'k1', meta('lanewright:lw-coord', 'take:confirm-stop'), 'lw --state /s --run r1 take --broker merge', [{ id: 'k1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  // The engine's own prompt shapes: neither names --run; both name files under <state>/<run>/.
  // Text they quote (the answer, a profile task) may carry another --run: their own fixed sentence wins.
  const rid = 'gamma-impl-1a2b3c4d'
  // Built by the engine's own prompt functions (run r1 of the waves-squash golden shape).
  const ec = buildConfig(SHAPES.find((x) => x.name === 'waves-squash')!.args, () => {})
  agent(wf, 'd1', meta('lanewright:lw-deliver', `deliver:${rid}`), deliverPrompt(ec, rid, `run npx vitest --run tests/foo.test.ts\n${helperPrompt({ ...ec, RUNDIR: '/s/r0' }, { id: 'q', type: 'runner', from: 'a/impl' })}`), [{ id: 'd1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  agent(wf, 'h1', meta('lanewright:lw-scout', 'Code_Scout:gamma/impl'), `${helperPrompt(ec, { id: rid, type: 'runner', from: 'gamma/impl' })}\nlw --state /s --run old status`, [{ id: 'h1', at: 0, model: 'model-a', usage: [4, 0, 0, 4] }])
  // Coordinator work is the run's, never a lane's, whatever its prompt names.
  agent(wf, 's1', meta('lanewright:lw-coord', 'stop:retry'), 'lw --state /s --run r1 stop', [{ id: 's1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  agent(wf, 'w1', meta('lanewright:lw-coord', 'barrier:w1'), 'lw --state /s --run r1 barrier', [{ id: 'w1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  agent(wf, 'cl1', meta('lanewright:lw-coord', 'claim'), 'lw --state /s --run r1 send --lane alpha --kind final', [{ id: 'cl1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  agent(wf, 'f1', meta('lanewright:lw-coord', 'final:gamma:retry'), 'lw --state /s --run r1 send --lane gamma', [{ id: 'f1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  agent(wf, 'g1', meta('lanewright:lw-impl', 'impl:gamma'), 'Edit packages/api/answers/index.ts.\nlw --state /s --run r1 --lane gamma', [{ id: 'g1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets' })
  mkdirSync(join(state, 'r1'), { recursive: true })
  writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${JSON.stringify({ ts: BASE / 1000 - 5, ev: 'state', lane: 'alpha', status: 'active', stage: 'impl' })}\n`)
  const r = c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session])
  const names = r.lanes.map((l: Json) => l.lane)
  assert.deepEqual(names.sort(), ['alpha', 'gamma'], 'no lane from take, stop, barrier or claim labels')
  // The helper and deliver agents count for run r1, not for a run quoted after the run directory.
  assert.equal(role(r, 'deliver').agents, 1)
  assert.equal(role(r, 'scout').agents, 1)
  assert.equal(r.lanes.find((l: Json) => l.lane === 'alpha').agents, 2, 'the claim agent is not charged to alpha')
  const gamma = r.lanes.find((l: Json) => l.lane === 'gamma')
  assert.deepEqual([gamma.by_stage, gamma.by_round], [{}, {}], 'a lane with no event data still has both keys')
  assert.equal(gamma.agents, 4, "gamma's impl, the scout and the delivery of its answer, and gamma's final retry")
  assert.ok(r.lanes.every((l: Json) => 'by_stage' in l && 'by_round' in l))
})

test("the metrics' lane label prefixes are exactly the engine's lane labels", () => {
  const src = readdirSync(new URL('../../src/engine/', import.meta.url), { recursive: true })
    .filter((f) => String(f).endsWith('.ts')).map((f) => readFileSync(new URL(`../../src/engine/${String(f)}`, import.meta.url), 'utf8')).join('\n')
  // Every `<prefix>:${...}` label the engine writes is either a lane label or one of the known others.
  const used = new Set([...src.matchAll(/label: `([a-z]+):\$\{/g)].map((m) => m[1]))
  const notLanes = ['deliver', 'probe'] // deliver:<request id> (handled apart), probe:<role>
  assert.deepEqual([...used].sort(), [...LANE_LABEL_PREFIXES, ...notLanes].sort())
})

test('a delivery from a hand-made box with a hyphen gets no lane', (t) => {
  const { c, session } = setup(t)
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  agent(wf, 'x1', meta('lanewright:lw-deliver', 'deliver:alpha-impl-2-1a2b3c4d'), 'lw --state /s --run r1', [{ id: 'x1', at: 0, model: 'model-a', usage: [1, 0, 0, 1] }])
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', session])
  assert.ok(!r.lanes.some((l: Json) => l.lane === 'alpha-impl'), JSON.stringify(r.lanes.map((l: Json) => l.lane)))
})

test('the report joins merge data: cost per merged PR, rounds, times, miss causes; --compare has a table with models', (t) => {
  const { c, session } = setup(t)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', pricing: { 'model-a': { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } } })
  const t0 = BASE / 1000
  const lines: Json[] = [
    { ts: t0 - 5, ev: 'state', lane: 'alpha', status: 'active', stage: 'impl' },
    { ts: t0 + 100, ev: 'state', lane: 'alpha', pr: 7, stage: 'review', round: 1 },
    { ts: t0 + 419, cmd: 'recv', lane: 'alpha', role: 'impl', took: 270, outcome: 'timeout', code: 0 },
    { ts: t0 + 900, ev: 'state', lane: 'alpha', status: 'merged' },
  ]
  mkdirSync(join(state, 'r1'), { recursive: true })
  writeFileSync(join(state, 'r1', 'metrics.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  // Two merge requests (a second after a ci_failed answer): the time counts from the first one.
  mkdirSync(join(state, 'r1', 'requests', 'taken'), { recursive: true })
  for (const [id, type, ts] of [['alpha-review-1', 'merge', t0 + 600], ['alpha-review-2', 'merge', t0 + 800], ['alpha-review-3', 'explore', t0 + 10]] as const) {
    writeJson(join(state, 'r1', 'requests', 'taken', `${id}.json`), { id, type, from: 'alpha/review', ts })
  }
  const r = c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session, '--compare', 'r2'])
  assert.deepEqual(r.lanes[0].merge, { merged: true, pr: 7, rounds: 1, wall_secs: 900, pr_to_merge_secs: 800, request_to_merge_secs: 300 })
  assert.equal(r.merge_summary.merged_prs, 1)
  assert.equal(r.merge_summary.cost_per_merged_pr, r.lanes[0].cost)
  assert.equal(r.cache_miss_causes.after_wait, 1)
  // the agent's transcript has no tool call before the miss, so the event log's `recv` is not charged with it
  assert.equal(r.cache_miss_causes.unmatched, 1)
  assert.deepEqual(r.cache_miss_causes.by_cmd, {})
  assert.equal(r.cache_miss_causes.other, 0)
  const table = r.compare.delta.table
  assert.deepEqual(table.map((x: Json) => [x.kind, x.name]), [['total', 'total'], ['role', 'impl'], ['role', 'review'], ['model', 'model-a'], ['model', 'model-b']])
  const mb = table[4]
  assert.equal(mb.second, null)
  assert.equal(mb.delta.weighted, -mb.first.weighted)
  assert.equal(r.compare.delta.models.length, 2)
  // without an event log nothing of the merge data appears
  const plain = c.cli(['metrics', '--run', 'r1', '--transcripts', session])
  assert.equal(plain.merge_summary, undefined)
  assert.equal(plain.lanes[0].merge, undefined)
})
