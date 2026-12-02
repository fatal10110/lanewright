// Scenario 4c of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/04c-retry-drains-stale-no-change.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AUTHORITATIVE } from '../../src/shared/protocol.ts'
import { run, lane, by } from '../harness.ts'

test("4c. Retry: a stale no_change message from the earlier run is drained, and an unresolved lane gets a fresh round budget on top of the rounds it used.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('n', 'A'), lane('u', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, retry: ['n', 'u'] }, {
    $status: ['n|no_change|impl||', 'u|unresolved|fix|100|8'], $preload: [['n', 'no_change']], u: { reviewRounds: 1 },
  })
  const r = by(res)
  assert.equal(r.n.status, 'merged')
  assert.equal(r.u.status, 'merged')
  assert.ok(w.rev.u.prompts[0].includes('N >= 16'), 'retry budget = used rounds + maxRounds')
  assert.ok(w.rev.u.prompts[0].includes(AUTHORITATIVE), 'the resumed reviewer reads the current state')
})
