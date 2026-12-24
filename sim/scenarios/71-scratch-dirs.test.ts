// Scenario 71 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/71-scratch-dirs.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

// The directory a prompt names for temporary files (exactly one per prompt).
const scratchOf = (prompt: string) => {
  const all = [...prompt.matchAll(/Temporary files: (\S+)\/ is your scratch directory and the only place/g)]
  assert.equal(all.length, 1, prompt.slice(0, 200))
  assert.ok(prompt.includes('Never use a shared name in /tmp'))
  return all[0]![1]!.replace(/^.*\/lanes\//, '')
}

test('71. Every agent that writes files of its own is told its own scratch directory: per lane and role, per request for a helper (#193).', async () => {
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const all: string[] = []
  const sc: any = { a: {}, b: {}, $allPrompts: all }
  const { w } = await run({ run: 'sim', track: 'A', plan }, sc)
  for (const s of ['a', 'b']) {
    assert.equal(scratchOf(sc[s].prompts[0]), `${s}/scratch/impl`)
    assert.equal(scratchOf(w.rev[s].prompts[0]), `${s}/scratch/review`)
    assert.equal(scratchOf(all.find((p) => p.includes(`for lane "${s}"`) && p.includes('brief.md <<'))!), `${s}/scratch/brief`)
  }

  const brokers: string[] = []
  const profile = { helpers: { runner: { describe: 'z', role: 'runner' }, own: { describe: 'y', task: 'Do the thing.' } } }
  await run({ run: 'sim', role: 'helper', plan, profile }, {
    $allPrompts: brokers, $take: [[{ id: 'h1', type: 'runner', from: 'a/impl' }, { id: 'h2', type: 'own', from: 'a/review' }]],
  })
  await run({ run: 'sim', role: 'merger', plan }, { $allPrompts: brokers, $take: [[{ id: 'm1', type: 'merge', from: 'b/review' }]] })
  const of = (start: string) => scratchOf(brokers.find((p) => p.includes(start))!)
  assert.equal(of('Helper request h1 '), 'a/scratch/h1')
  assert.equal(of('Helper request h2 '), 'a/scratch/h2')
  assert.equal(of('merge agent for lane "b"'), 'b/scratch/merge')
})
