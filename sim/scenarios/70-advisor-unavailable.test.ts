// Scenario 70 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/70-advisor-unavailable.test.ts).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { run, lane, by } from '../harness.ts'

const CLI = fileURLToPath(new URL('../../cli/lw.mjs', import.meta.url))

test('70. An implementation agent without the advisor tool records it: lw watch reports it once for the run, lw status counts both lanes, and the lanes merge.', async (t) => {
  const state = mkdtempSync(join(tmpdir(), 'lw-sim-70-'))
  t.after(() => rmSync(state, { recursive: true, force: true }))
  const lw = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [CLI, '--state', state, ...args], { encoding: 'utf8' }))
  const watched: any[] = []
  // The agent runs the command of its own prompt, with the value for a missing tool.
  const work = async (prompt: string) => {
    const m = /--run (\S+) --lane (\S+) --set advisor=consulted/.exec(prompt)
    assert.ok(m, 'the prompt carries the command that records the outcome')
    assert.ok(prompt.includes('`advisor=unavailable` when you have no advisor tool'))
    lw('state', '--run', m[1]!, '--lane', m[2]!, '--set', 'advisor=unavailable')
    watched.push(...lw('watch', '--run', m[1]!, '--wait', '0').changes.filter((c: any) => c.event === 'advisor_unavailable'))
  }
  const profile = { laneModels: [{ when: { labels: '^quest$' }, implModel: 'model-r', advisor: 'Consult on the data model only.' }] }
  const lanes = [lane('one', 'A', { labels: ['quest'] }), lane('two', 'A', { labels: ['quest'] })]
  const { res } = await run({ run: 'sim', track: 'A', plan: { tracks: ['A'], waves: [{ name: '1', lanes }] }, profile, restarts: 0 }, { one: { work }, two: { work } })
  for (const s of ['one', 'two']) assert.equal(by(res)[s].status, 'merged', JSON.stringify(by(res)[s]))
  assert.deepEqual(watched, [{ event: 'advisor_unavailable', lanes: ['one'] }])
  assert.equal(lw('status', '--run', 'sim').advisor_unavailable, 2)
})
