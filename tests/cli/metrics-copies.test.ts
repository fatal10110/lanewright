// `lw metrics`: an agent whose transcript is under `--transcripts` more than once is counted once,
// from its most complete copy (#170).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case } from './ported/helpers.ts'

const META = { agentType: 'lanewright:lw-impl', description: 'impl:alpha#1' }

/** The lines of one agent's transcript: its prompt, then `n` responses of 10, 20, ... input tokens. */
function lines(run: string, n: number): string[] {
  const recs: unknown[] = [{ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: `lw --state /s --run ${run} --lane alpha` } }]
  for (let i = 0; i < n; i++) {
    const usage = { input_tokens: 10 * (i + 1), cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
    recs.push({ type: 'assistant', timestamp: `2026-01-01T00:0${i + 1}:00.000Z`, message: { id: `m${i}`, model: 'model-a', role: 'assistant', content: [], usage } })
  }
  return recs.map((r) => JSON.stringify(r))
}

function write(dir: string, id: string, content: string[], meta = true): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `agent-${id}.jsonl`), content.join('\n'))
  if (meta) writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify(META))
}

const setup = (t: TestContext) => {
  const c = new Case(t)
  delete c.env.LW_STATE
  return c
}

test('copies of the transcripts give the report of one, and are counted', (t) => {
  const c = setup(t)
  const one = join(c.tmp, 'one')
  const two = join(c.tmp, 'two')
  for (const dir of [join(one, 's'), join(two, 's'), join(two, 'remote-control', 's')]) {
    write(dir, 'a1', lines('r1', 3))
    write(dir, 'a2', lines('r1', 2))
    write(dir, 'a3', lines('r2', 1))
  }
  const run = (dir: string) => c.cli(['metrics', '--run', 'r1', '--transcripts', dir])
  const { transcripts: _a, copies_left_out: none, ...single } = run(one)
  const { transcripts: _b, copies_left_out: left, ...copied } = run(two)
  assert.deepEqual(copied, single)
  assert.equal(none, 0)
  assert.equal(left, 3)
  assert.equal(copied.files, 3)
  assert.equal(copied.total.agents, 2)

  const both = c.cli(['metrics', '--run', 'r1', '--transcripts', two, '--compare', 'r1', '--compare-transcripts', two])
  assert.equal(both.compare.copies_left_out, 3)
  assert.equal(both.compare.delta.total.weighted, 0)
})

test('the most complete copy is read, wherever it lies, with the meta of another copy', (t) => {
  const c = setup(t)
  const full = lines('r1', 3)
  const cut = [...full.slice(0, 3), full[3]!.slice(0, 20)]
  // `a` sorts before `b`: the longer copy is found first for one agent and last for the other
  write(join(c.tmp, 'd', 'a'), 'x', cut)
  write(join(c.tmp, 'd', 'b'), 'x', full, false)
  write(join(c.tmp, 'd', 'a'), 'y', full)
  write(join(c.tmp, 'd', 'b'), 'y', cut)
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', join(c.tmp, 'd')])
  assert.equal(r.copies_left_out, 2)
  assert.equal(r.total.turns, 6)
  assert.equal(r.total.weighted, 120)
  assert.equal(r.lanes[0].agents, 2)
  assert.equal(r.roles.length, 1)
})
