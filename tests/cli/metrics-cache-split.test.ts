// `lw metrics` (#171): a cache write is priced and weighted by its lifetime, 5 minutes or 1 hour.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const writes = (five: number, hour: number): Json => ({ cache_creation_input_tokens: five + hour, cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } })

/** The report of one run with one response per usage, at input 100 per million (writes: 125 and 200). */
function metrics(t: TestContext, usage: Json, rates: Json = {}, ...args: string[]): Json {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  mkdirSync(session, { recursive: true })
  const recs = [
    { type: 'user', message: { role: 'user', content: 'node /p/cli/lw.mjs --state /s/.lanewright recv --run r1 --lane alpha --box impl' } },
    { type: 'assistant', requestId: 'req_1', message: { id: 'm_1', model: 'model-a', role: 'assistant', content: [], usage } },
  ]
  writeFileSync(join(session, 'agent-a1.jsonl'), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  const state = join(c.tmp, 'state')
  writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', pricing: { 'model-a': { input: 100, output: 500, cacheRead: 10, ...rates } } })
  return c.cli(['--state', state, 'metrics', '--run', 'r1', '--transcripts', session, ...args])
}

for (const [name, usage, parts, weighted, cost] of [
  ['1-hour writes only', writes(0, 1000), [1000, 0, 1000], 2000, 0.2],
  ['5-minute writes only', writes(1000, 0), [1000, 1000, 0], 1250, 0.125],
  ['both lifetimes', writes(400, 600), [1000, 400, 600], 1700, 0.17],
  ['no split counts as 5-minute', { cache_creation_input_tokens: 1000 }, [1000, 1000, 0], 1250, 0.125],
] as const) {
  test(`cache writes: ${name}`, (t) => {
    const r = metrics(t, usage)
    for (const row of [r.total, r.roles[0], r.lanes[0], r.models[0]]) assert.deepEqual([row.cache_write, row.cache_write_5m, row.cache_write_1h], parts)
    assert.equal(r.total.weighted, weighted)
    assert.equal(r.total.cost, cost)
  })
}

test('cacheWrite alone prices both lifetimes as before; cacheWrite1h prices 1-hour writes apart', (t) => {
  const usage = writes(400, 600)
  assert.equal(metrics(t, usage, { cacheWrite: 110 }).total.cost, 0.11)
  assert.equal(metrics(t, usage, { cacheWrite: 110, cacheWrite1h: 300 }).total.cost, 0.224)
  assert.equal(metrics(t, usage, { cacheWrite1h: 300 }).total.cost, 0.23)
})

test('--w-cache-write-1h sets the weight of a 1-hour write', (t) => {
  assert.equal(metrics(t, writes(400, 600), {}, '--w-cache-write-1h', '1.25').total.weighted, 1250)
})

test('an advisor iteration splits its cache write too', (t) => {
  const r = metrics(t, { iterations: [{ type: 'advisor_message', model: 'model-a', ...writes(400, 600) }] })
  assert.equal(r.total.advisor.weighted, 1700)
  assert.equal(r.total.advisor.input, 1000)
  assert.equal(r.total.cost, 0.17)
})
