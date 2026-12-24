// lw metrics: the lanes whose rule asks for the advisor against the consults in the transcripts (#172).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../../cli/lw.mjs', import.meta.url))

test('advisor_lanes: expected against consulted, and absent without an advisor rule', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-advisor-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = join(dir, 'state')
  const tx = join(dir, 'transcripts')
  mkdirSync(join(state, 'r'), { recursive: true })
  mkdirSync(tx)
  const lw = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [CLI, '--state', state, ...args], { encoding: 'utf8' }))
  const lanes = ['yes', 'no', 'notrun'].map((slug) => ({ slug, labels: ['quest'] })).concat({ slug: 'plain', labels: ['infra'] })
  writeFileSync(join(state, 'r', 'plan.json'), JSON.stringify({ lanes }))
  const agent = (slug: string, advisor: boolean) => {
    const usage = { input_tokens: 10, output_tokens: 5, ...(advisor ? { iterations: [{ type: 'message', input_tokens: 10, output_tokens: 5 }, { type: 'advisor_message', model: 'm2', input_tokens: 20, output_tokens: 2 }] } : {}) }
    writeFileSync(join(tx, `agent-${slug}.jsonl`), [
      { type: 'user', message: { role: 'user', content: `lw --state /s --run r --lane ${slug}` } },
      { type: 'assistant', requestId: `req-${slug}`, message: { id: `msg-${slug}`, role: 'assistant', model: 'm1', usage, content: [] } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n')
    writeFileSync(join(tx, `agent-${slug}.meta.json`), JSON.stringify({ agentType: 'lanewright:lw-impl', description: `impl:${slug}` }))
  }
  agent('yes', true)
  agent('no', false)
  agent('plain', false)
  lw('state', '--run', 'r', '--lane', 'no', '--set', 'advisor=unavailable')
  const report = () => lw('metrics', '--run', 'r', '--transcripts', tx)

  writeFileSync(join(state, 'profile.json'), JSON.stringify({ root: dir, laneModels: [{ when: { labels: '^quest$' }, advisor: 'x' }] }))
  assert.deepEqual(report().advisor_lanes, { expected: 2, consulted: 1, unavailable: 1, no_consult: ['no'] })

  writeFileSync(join(state, 'profile.json'), JSON.stringify({ root: dir }))
  assert.equal(report().advisor_lanes, undefined)
})
