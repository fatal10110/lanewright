// `lw metrics`: `batchable.same_file`, the batchable turns that read a file the previous turn read.
// One agent, weights input 1 (every response has only input tokens), turns:
//   t1 Read a (1)  t2 Read a (2, batchable, same file)  t3 Read b (4, batchable, other file)
//   t4 sed -n 1,9p src/x.ts (8, batchable, other file)  t5 sed -n 10,19p ./src/x.ts (16, batchable, same file)
//   t6 Edit (32)  t7 Read src/x.ts (64, follows a write)  t8 Read src/x.ts (128, batchable, same file)
//   -> batchable 5 turns (2+4+8+16+128 = 158), same_file 3 turns (2+16+128 = 146).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { filesOf } from '../../src/cli/metrics-report.ts'
import { Case } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

type Call = [string, Json]
const rd = (file_path: string): Call => ['Read', { file_path }]
const sh = (command: string): Call => ['Bash', { command }]

function fixture(tmp: string): string {
  const session = join(tmp, 'session')
  const dir = join(session, 'subagents', 'workflows', 'wf_1')
  mkdirSync(dir, { recursive: true })
  const turns: [Call, number][] = [
    [rd('a'), 1], [rd('a'), 2], [rd('b'), 4], [sh('sed -n 1,9p src/x.ts'), 8], [sh('sed -n 10,19p ./src/x.ts'), 16],
    [['Edit', { file_path: 'a' }], 32], [rd('src/x.ts'), 64], [rd('src/x.ts'), 128],
  ]
  const recs: Json[] = [{ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'lw --state /s --run r1 --lane alpha' } }]
  turns.forEach(([[name, input], tokens], i) => {
    const usage = { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
    recs.push({
      type: 'assistant', timestamp: new Date(Date.parse('2026-01-01T00:01:00.000Z') + i * 10000).toISOString(), requestId: `req_${i}`,
      message: { id: `m${i}`, model: 'model-a', role: 'assistant', content: [{ type: 'tool_use', id: `tu_${i}`, name, input }], usage },
    })
    recs.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } })
  })
  writeFileSync(join(dir, 'agent-a1.jsonl'), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeFileSync(join(dir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'lanewright:lw-impl', description: 'impl:alpha#1' }))
  return session
}

test('same_file counts the batchable turns that read a file the previous turn read', (t) => {
  const c = new Case(t)
  delete c.env.LW_STATE
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', fixture(c.tmp)])
  assert.deepEqual(r.total.batchable, { turns: 5, weighted: 158, same_file: { turns: 3, weighted: 146 } })
  assert.deepEqual(r.roles[0].batchable.same_file, { turns: 3, weighted: 146 })
  assert.deepEqual(r.lanes[0].batchable.same_file, { turns: 3, weighted: 146 })
})

test('filesOf takes tool paths and path-like shell words only', () => {
  assert.deepEqual(filesOf({ file_path: './a/b.ts' }, null), ['a/b.ts'])
  assert.deepEqual(filesOf({ path: 'src' }, null), [])
  assert.deepEqual(filesOf({}, "cd /w && sed -n '1,5p' src/x.ts | head -5 2>/dev/null"), ['src/x.ts'])
  assert.deepEqual(filesOf({}, 'cd /w/lane && git diff --stat origin/main..HEAD'), [])
  assert.deepEqual(filesOf({}, 'git -C /w/lane log -3 a.ts'), ['a.ts'])
  assert.deepEqual(filesOf({}, 'cd /w && rg foo src -m 5'), [])
  assert.deepEqual(filesOf({}, 'rg -m 5 foo --glob "*.ts" https://x.io/a.b'), [])
})
