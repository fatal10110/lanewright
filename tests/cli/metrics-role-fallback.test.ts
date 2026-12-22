// `lw metrics` (#129): an agent whose meta has no agentType takes its role from the records' attributionAgent.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

function write(dir: string, id: string, meta: Json | null, attribution: string | null): void {
  mkdirSync(dir, { recursive: true })
  const at = attribution ? { attributionAgent: attribution } : {}
  const recs = [
    { type: 'user', message: { role: 'user', content: 'lw --state /s --run r1 --lane alpha' }, ...at },
    { type: 'assistant', requestId: `req_${id}`, timestamp: '2026-01-01T00:00:00.000Z', ...at,
      message: { id: `m_${id}`, model: 'model-a', role: 'assistant', content: [{ type: 'text' }], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]
  writeFileSync(join(dir, `agent-${id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  if (meta) writeJson(join(dir, `agent-${id}.meta.json`), meta)
}

function roles(t: TestContext, attribution: string | null, meta: Json | null): string[] {
  const c = new Case(t)
  delete c.env.LW_STATE
  const session = join(c.tmp, 'session')
  write(join(session, 'subagents', 'workflows', 'wf_1'), 'a1', meta, attribution)
  return c.cli(['metrics', '--run', 'r1', '--transcripts', session]).roles.map((x: Json) => x.role)
}

test('no meta: the role comes from attributionAgent', (t) => {
  assert.deepEqual(roles(t, 'lanewright:lw-impl', null), ['impl'])
})
test('a meta without agentType: the role comes from attributionAgent', (t) => {
  assert.deepEqual(roles(t, 'lanewright:lw-review', { description: 'x' }), ['review'])
})
test('the meta agentType wins over a different attributionAgent', (t) => {
  assert.deepEqual(roles(t, 'lanewright:lw-review', { agentType: 'lanewright:lw-impl' }), ['impl'])
})
test('neither: the role stays unknown', (t) => {
  assert.deepEqual(roles(t, null, null), ['unknown'])
})
