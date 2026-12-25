// Scenario 74 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/74-note-wake.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, count, tick } from '../harness.ts'

const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
const args = { run: 'sim', track: 'A', plan, maxCheckpoints: 1 }

// The merge waits (a red base) until the note had its chance, so only the note can start an agent.
async function noteWhileHeld(wake: boolean) {
  const scen: any = { $baseRed: true }
  const release = async (until: () => boolean) => {
    while (!until()) await tick()
    scen.$baseRed = false
  }
  const a: any = scen.a = {
    ckptWhenAllowed: true,
    merges: ['base_red', 'merged'],
    held: (note: (t: string, wake?: boolean) => void) => {
      note('use the new flag', wake)
      void release(wake ? () => !!a.log?.length : () => scen.$implWatches >= 3)
    },
  }
  const { res, w } = await run(args, scen)
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  return { a, w }
}

test("74. A note sent with --wake to a lane past its checkpoint starts one implementation agent, which reads it; an ordinary note starts none.", async () => {
  const woken = await noteWhileHeld(true)
  assert.equal(count(woken.w, 'impl:a'), 2, 'the checkpointed agent and the one the note started')
  assert.deepEqual(woken.a.log, ['note: use the new flag'])
  const plain = await noteWhileHeld(false)
  assert.equal(count(plain.w, 'impl:a'), 1)
  assert.equal(plain.a.log, undefined)
})
