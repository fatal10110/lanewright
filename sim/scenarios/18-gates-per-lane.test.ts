// Scenario 18 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/18-gates-per-lane.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

test("18. Gates per lane: a gate applies when it has no `when`, its `when` matches, or the lane names it; an owner-approval lane never asks for a merge and ends awaiting_owner, its dependents wait.", async () => {
  const profile = { gates: ['ci', { kind: 'local', name: 'verify', run: 'make verify', when: { labels: '^ui$' } },
    { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
  const lanes = [
    { slug: 'plain', track: 'A', issues: [1] },
    { slug: 'ui', track: 'A', issues: [2], labels: ['ui'] },
    { slug: 'named', track: 'A', issues: [3], gates: ['verify'] },
    { slug: 'dose', track: 'A', issues: [4], labels: ['safety'] },
    { slug: 'after', track: 'A', issues: [5], deps: ['dose'] }]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc: any = { dose: { merges: ['ready'] } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, brief: false }, sc)
  const r = by(res)
  assert.equal(r.dose.status, 'awaiting_owner')
  assert.equal(r.after.status, 'skipped', 'a lane waiting for its owner does not satisfy a dependency')
  const rp = w.rev.dose.prompts[0]
  assert.ok(rp.includes('your request never merges') && rp.includes('--type merge'), 'the owner lane asks for a gate check, not a merge')
  assert.ok(rp.includes('ready (every gate but the owner') && rp.includes('send final {"reason":"awaiting_owner"}'))
  assert.ok(rp.includes('"status":"ready|merged|conflict|ci_failed|threads_open|awaiting_owner|head_moved|merge_blocked|retry"'), 'answers listed for the lane')
  assert.ok(w.rev.plain.prompts[0].includes('--type merge'))
  assert.ok(sc.dose.prompts[0].includes('"Needs owner approval"'))

  // The merger: the gate list follows the lane; an owner lane's reviewer request runs every gate but
  // the owner's and never merges; the owner's own request runs them all and records what is left.
  const mscen: any = { $take: [[
    { id: 'm1', type: 'merge', from: 'plain/review' }, { id: 'm2', type: 'merge', from: 'ui/review' },
    { id: 'm3', type: 'merge', from: 'named/review' }, { id: 'm4', type: 'merge', from: 'dose/review' },
    { id: 'm5', type: 'merge', from: 'dose/owner' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan, profile }, mscen)
  const mp = Object.fromEntries(mscen.$mergePrompts.map((x: any) => [x.match(/lane "([a-z-]+)"/)[1], x]))
  assert.ok(mp.plain.includes('--gates ci,closing-refs --broker'), 'no when: every lane')
  assert.ok(mp.ui.includes('--gates ci,verify,closing-refs --broker'), 'when matches')
  assert.ok(mp.named.includes('--gates ci,verify,closing-refs --broker'), 'named by the lane')
  const dose: any = mscen.$mergePrompts.filter((x: any) => x.includes('lane "dose"'))
  assert.equal(dose.length, 2)
  assert.ok(dose[0].includes('--gates ci,closing-refs --broker') && dose[0].includes('never merge') && !dose[0].includes('merge_method=squash'), 'gate check only')
  assert.ok(dose[1].includes('--gates ci,owner,closing-refs --broker') && dose[1].includes('merge_method=squash') && dose[1].includes('no lane agent waits on your answer'))
  assert.ok(mp.plain.includes(' head-check --run sim --lane plain --approved <requested head>'), 'the head check goes through lw head-check')
  assert.ok(mp.plain.includes('field "kind"'))
  assert.equal(m.res.handled.length, 5)
})
