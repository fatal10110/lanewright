// Scenario 65 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/65-early-gates.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

test('65. Early gates: the review agent of a lane with local gates starts them on every head it reviews; the merge step is unchanged, and so is every prompt with the field unset.', async () => {
  const gates = ['ci', { kind: 'local', name: 'verify', run: 'make verify', when: { labels: '^ui$' } },
    { kind: 'local', name: 'e2e', run: 'make e2e', when: { labels: '^ui$' } }]
  const lanes = [{ slug: 'ui', track: 'A', issues: [1], labels: ['ui'] }, { slug: 'plain', track: 'A', issues: [2] }]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const prompts = async (profile: Record<string, unknown>) => {
    const sc: any = { ui: { verdicts: ['fix', 'clean'] } }
    const { res, w } = await run({ run: 'sim', track: 'A', plan, profile: { gates, ...profile }, brief: false }, sc)
    assert.equal(by(res).ui.status, 'merged')
    const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'ui/review' }]] }
    await run({ run: 'sim', role: 'merger', plan, profile: { gates, ...profile } }, mscen)
    return { ui: w.rev.ui.prompts[0] as string, plain: w.rev.plain.prompts[0] as string, merge: mscen.$mergePrompts[0] as string }
  }
  const off = await prompts({})
  const on = await prompts({ earlyGates: true })
  const call = / gate --run sim --lane ui --head <sha> --gates verify,e2e --early\b/
  assert.match(on.ui, call, 'one call, the local gates only')
  assert.ok(on.ui.includes('on every head you review or take to merge (each ready you accept, and a head_moved head)'), 'every reviewed head, fix rounds included')
  assert.doesNotMatch(on.plain, /--early/, 'no local gate, no early call')
  assert.doesNotMatch(off.ui, /--early|Early gates/)
  assert.equal(on.plain, off.plain)
  assert.equal(on.merge, off.merge, 'the merge step is the same')
})
