// Scenario 37 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/37-wait-secs.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

// Every prompt of a track run (two waves: barrier), a graph worker (claim) and the merger (take, gate).
async function prompts(extra: any): Promise<string[]> {
  const all: string[] = []
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }, { name: '2', lanes: [lane('b', 'A')] }] }
  await run({ run: 'sim', track: 'A', plan: two, restarts: 0, ...extra }, { $allPrompts: all })
  const graph = { lanes: [{ slug: 'a', issues: [1] }] }
  await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: graph, brief: false, ...extra }, { $plan: graph, $allPrompts: all })
  await run({ run: 'sim', role: 'merger', plan: { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }, ...extra }, { $allPrompts: all, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  return all
}

// "<command> <seconds>" for every wait (--wait) and pause (--secs) the prompts ask for.
function waits(all: string[]): Map<string, Set<number>> {
  const m = new Map<string, Set<number>>()
  for (const p of all) {
    for (const x of p.matchAll(/lw\.mjs --state \S+ ([a-z-]+)\b[^\n`]*?--(?:wait|secs) (\d+)/g)) {
      if (!m.has(x[1])) m.set(x[1], new Set())
      m.get(x[1])!.add(Number(x[2]))
    }
  }
  return m
}

const EVERY = ['answer-wait', 'ask', 'barrier', 'claim', 'gate', 'recv', 'take']

test('37. One setting (waitSecs: arg, else profile, else 270) reaches every wait the prompts ask for; the polling counts scale with it.', async () => {
  const dfltAll = await prompts({})
  const dflt = waits(dfltAll)
  assert.ok(dfltAll.some(p => p.includes('run it again (at most 26 runs, about 117 min)')), 'the default gate covers about two hours')
  for (const k of EVERY) assert.ok(dflt.has(k), `the prompts ask for a ${k} wait`)
  for (const [k, v] of dflt) assert.ok([...v].every(n => n <= 270), `with defaults no ${k} waits over 270 s: ${[...v]}`)
  assert.ok(dflt.get('recv')!.has(270))

  const arg = await prompts({ waitSecs: 123 })
  const set = waits(arg)
  for (const k of EVERY) assert.ok(set.get(k)!.has(123), `${k} uses the waitSecs arg`)
  // The short take that confirms a stop (5 s) and the claim that only records (0 s) keep their values.
  const short: Record<string, number[]> = { take: [5], claim: [0], pause: [20] }
  for (const [k, v] of set) assert.deepEqual([...v].filter(n => n !== 123), (short[k] || []).filter(n => v.has(n)), `${k} waits only waitSecs`)
  assert.ok(set.get('pause')!.has(123), 'the pause after a merge broker error is a wait too')
  // 3420 s (57 min) per polling agent: 27 waits of 123 s.
  assert.ok(arg.some(p => p.includes('at most 27 recv runs')))
  assert.ok(arg.some(p => /at most 27 runs in total/.test(p)), 'take')
  // The gate keeps about two hours of pending CI: ceil(6840 / 123) = 56 runs.
  assert.ok(arg.some(p => p.includes('run it again (at most 56 runs, about 115 min)')), 'gate')
  assert.ok((await prompts({ waitSecs: 10 })).some(p => p.includes('at most 120 runs, about 20 min)')), 'the gate stays under lw-merge\'s turn cap')

  const prof = waits(await prompts({ profile: { waitSecs: 200 } }))
  assert.ok(prof.get('recv')!.has(200) && !prof.get('recv')!.has(270), 'the profile sets it')
  const both = waits(await prompts({ waitSecs: 150, profile: { waitSecs: 200 } }))
  assert.deepEqual([...both.get('recv')!], [150], 'the arg wins over the profile')
  const bad = waits(await prompts({ waitSecs: 900, profile: { waitSecs: 0 } }))
  assert.deepEqual([...bad.get('recv')!], [270], 'values out of range fall back to 270')

  const old = await prompts({ waitSecs: 570 })
  assert.ok(old.some(p => p.includes('at most 6 recv runs')), '570 s keeps the old six polls')
  assert.ok(old.some(p => p.includes('run it again (at most 12 runs, about 114 min)')), '570 s keeps the old twelve gate runs')
  assert.ok(old.some(p => p.includes('at most 12 recv runs')) === false)
})
