// Scenario 54 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/54-owner-lane-merged-outside.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'
import { MERGED_OUTSIDE } from '../../src/shared/protocol.ts'

test('54. An owner-approval lane whose PR was merged outside the run (the merge agent answers merged to the gate check) ends merged, and its dependents run.', async () => {
  const profile = { gates: ['ci', { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
  const lanes = [
    { slug: 'dose', track: 'A', issues: [4], labels: ['safety'] },
    { slug: 'after', track: 'A', issues: [5], deps: ['dose'] }]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc: any = { dose: { merges: ['merged'] } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, brief: false }, sc)
  const r = by(res)
  assert.equal(r.dose.status, 'merged', 'a merged answer ends the owner lane merged, not awaiting_owner')
  assert.equal(r.after.status, 'merged', 'the dependent of a merged owner lane runs')
  const rp = w.rev.dose.prompts[0]
  assert.ok(rp.includes(`${MERGED_OUTSIDE}; the merge agent recorded it): send final {"reason":"merged"`), 'the owner lane review agent acts on merged')
})
