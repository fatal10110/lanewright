// Scenario 19b of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/19b-pr-only-owner-approval.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("19b. pr-only with an owner-approval lane: the owner's approved head ends the lane ready (its PR open), not awaiting_owner again; a reviewer's request is only a gate check.", async () => {
  const profile = { gates: ['ci', { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
  const one = { tracks: ['A'], integrate: 'pr-only', waves: [{ name: '1', lanes: [{ slug: 'dose', track: 'A', issues: [4], labels: ['safety'] }] }] }
  const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'dose/review' }, { id: 'm2', type: 'merge', from: 'dose/owner' }]] }
  await run({ run: 'sim', role: 'merger', plan: one, profile }, mscen)
  const [gate, owner] = mscen.$mergePrompts
  assert.ok(gate.includes('--gates ci,closing-refs --broker') && !gate.includes('--set status=ready'))
  assert.ok(owner.includes('--gates ci,owner,closing-refs --broker') && !owner.includes('merge_method=squash'))
  assert.ok(/If you answer ready, also run [^:]*? state --run sim --lane dose --set status=ready/.test(owner), 'the approved lane is recorded as finished')
  assert.ok(owner.includes('If you answer anything but ready or merged, also run'), 'ready is not sent back to the owner')
})
