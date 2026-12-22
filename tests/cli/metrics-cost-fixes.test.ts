// `lw metrics` (#154): --run only from an lw command line, pricing needs cacheRead, cost_share and the token-share note.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

function write(dir: string, id: string, role: string, prompt: string, model: string, usage: [number, number]): void {
  mkdirSync(dir, { recursive: true })
  const recs = [
    { type: 'user', message: { role: 'user', content: prompt } },
    { type: 'assistant', requestId: `req_${id}`, timestamp: '2026-01-01T00:00:00.000Z',
      message: { id: `m_${id}`, model, role: 'assistant', content: [{ type: 'text' }], usage: { input_tokens: usage[0], output_tokens: usage[1] } } },
  ]
  writeFileSync(join(dir, `agent-${id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeJson(join(dir, `agent-${id}.meta.json`), { agentType: `lanewright:lw-${role}` })
}

function setup(t: TestContext, pricing?: unknown): { c: Case, session: string, state: string } {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  const lw = 'node /p/cli/lw.mjs --state /s/.lanewright recv --run r1 --lane alpha --box impl'
  const quoted = 'npm run test:unit -- --run src/example.test.ts'
  write(wf, 'a1', 'impl', `Brief:\n${quoted}\n${lw}\n${quoted}`, 'model-a', [100, 100])
  write(wf, 'a2', 'impl', `${lw}\nBrief:\n${quoted}`, 'model-a', [100, 100])
  write(wf, 'b1', 'review', `${quoted}\nnode /p/cli/lw.mjs --state /s/.lanewright recv --run r1 --lane alpha --box review`, 'model-b', [100, 100])
  write(wf, 'c1', 'impl', `${quoted}\nnode /p/cli/lw.mjs --state /s/.lanewright recv --run r2 --lane beta --box impl`, 'model-a', [1, 1])
  const state = join(c.tmp, 'state')
  if (pricing !== undefined) writeJson(join(state, 'profile.json'), { root: '/nonexistent', repo: 'acme/widgets', pricing })
  return { c, session, state }
}
const metrics = (x: { c: Case, session: string, state: string }) => x.c.cli(['--state', x.state, 'metrics', '--run', 'r1', '--transcripts', x.session])

test('a quoted --run of another tool does not move an agent to another run', (t) => {
  const r = metrics(setup(t))
  assert.equal(r.agents, 3)
  assert.equal(r.skipped.other_runs, 1)
  assert.equal(r.skipped.no_run, 0)
})

test('an entry without cacheRead is unpriced, with the reason; no rate is assumed', (t) => {
  const r = metrics(setup(t, { 'model-a': { input: 1, output: 5, cacheRead: 0.1 }, 'model-b': { input: 1, output: 5 } }))
  assert.deepEqual(r.unpriced_models, ['model-b'])
  assert.match(r.unpriced_reasons['model-b'], /lacks cacheRead/)
  assert.equal(r.models.find((x: Json) => x.model === 'model-b').cost, 0)
  const only = metrics(setup(t, { 'model-a': { input: 1, output: 5 } }))
  assert.deepEqual(only.unpriced_models, ['model-a', 'model-b'])
  assert.equal(only.total.cost, 0)
})

test('with pricing every role and lane has a cost_share; without it a multi-model run points to pricing', (t) => {
  const r = metrics(setup(t, { 'model-a': { input: 1, output: 1, cacheRead: 0.1 }, 'model-b': { input: 3, output: 3, cacheRead: 0.3 } }))
  // impl: 2 x 200 tokens at 1; review: 200 tokens at 3
  assert.equal(r.roles.find((x: Json) => x.role === 'impl').cost_share, 0.4)
  assert.equal(r.roles.find((x: Json) => x.role === 'review').cost_share, 0.6)
  assert.equal(r.lanes[0].cost_share, 1)
  assert.equal(r.total.cost_share, undefined)
  assert.equal(r.pricing_hint, undefined)
  assert.match(r.share_basis, /weighted tokens/)
  const plain = metrics(setup(t))
  assert.equal(plain.roles[0].cost_share, undefined)
  assert.match(plain.pricing_hint, /set pricing/)
})
