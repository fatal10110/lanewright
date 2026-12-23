// Scenario 42 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/42-closing-refs.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, by } from '../harness.ts'

test('42. Closing references: a merge that would close another issue is sent back like an open thread; the lane edits the description and merges; local runs have no such check.', async () => {
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [{ slug: 'a', track: 'A', issues: [1] }] }] }
  const sc: any = { a: { merges: ['threads_open', 'merged'] } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, brief: false }, sc)
  assert.equal(by(res).a.status, 'merged')
  assert.equal(w.rev.a.merges, 2, 'the merge failed once')
  assert.ok(w.rev.a.prompts[0].includes('Notes starting "closing-refs:"') && w.rev.a.prompts[0].includes('review nothing: go to step 4'))
  assert.ok(sc.a.prompts[0].includes('not even negated') && sc.a.prompts[0].includes('--set closes=<n,n>'), 'the lane prompt carries the rule')

  const mergerPrompt = async (profile: any) => {
    const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
    await run({ run: 'sim', role: 'merger', plan, profile }, mscen)
    return mscen.$mergePrompts[0] as string
  }
  const mp = await mergerPrompt({})
  assert.ok(mp.includes('--gates ci,closing-refs ') && mp.includes('kind closing-refs: merging would close') && mp.includes('"merge_args"'))
  const prOnly = await mergerPrompt({ integrate: 'pr-only' })
  assert.ok(prOnly.includes('warn whoever merges') && prOnly.includes('/issues/<pr>/comments'), 'a pr-only run warns on the PR')
  assert.ok((await mergerPrompt({ gates: [] })).includes('--gates closing-refs '), 'a run without gates still checks')
  assert.ok(!(await mergerPrompt({ integrate: 'local' })).includes('closing-refs'), 'no PR, nothing to check')
})
