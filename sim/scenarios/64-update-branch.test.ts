// Scenario 64 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/64-update-branch.test.ts).
// The fake merge agent makes no GitHub call, so these check the steps the merge prompt gives it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }

async function mergePromptFor(profile: any, over: any = {}): Promise<string> {
  const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: { ...plan, ...over }, profile }, mscen)
  return mscen.$mergePrompts[0]
}

const step = (mp: string, n: number) => mp.split('\n').find((l) => l.startsWith(`${n}. `))!

test('64a. updateBranch required: a lane that is only behind is merged without an update.', async () => {
  const update = step(await mergePromptFor({ updateBranch: 'required' }), 2)
  assert.ok(update.includes('never for behind_by alone') && update.includes('continue without an update, even when behind_by > 0'))
  assert.ok(!update.includes('only when pr-state shows behind_by > 0'))
})

test('64b. updateBranch required: a lane GitHub refuses as behind is updated.', async () => {
  const mp = await mergePromptFor({ updateBranch: 'required' })
  assert.ok(step(mp, 2).includes('"mergeable_state": "behind", or when the merge call of step 4 says so') && step(mp, 2).includes('/update-branch'))
  const merge = step(mp, 4)
  // The update comes before the rule that answers merge_blocked for branch protection.
  const at = merge.indexOf("run step 2's update-branch call now")
  assert.ok(at > 0 && at < merge.indexOf('answer merge_blocked with notes "merge refused'))
  assert.ok(merge.includes('not up to date or out of date') && merge.includes('"dirty", answer conflict'))
  assert.ok(!merge.includes('or "not up to date": back to step 1'))
  // A missing required check is a branch-protection refusal (merge_blocked), not a reason to update.
  assert.ok(!merge.includes('required status check is expected'))
})

test('64c. updateBranch required in a pr-only run: only mergeable_state asks for the update.', async () => {
  const update = step(await mergePromptFor({ updateBranch: 'required' }, { integrate: 'pr-only' }), 2)
  assert.ok(update.includes('"mergeable_state": "behind": gh api') && !update.includes('merge call'))
})

test('64d. updateBranch unset is always: a lane that is behind is updated first.', async () => {
  const mp = await mergePromptFor({})
  assert.equal(mp, await mergePromptFor({ updateBranch: 'always' }))
  assert.ok(step(mp, 2).startsWith('2. Update: only when pr-state shows behind_by > 0: gh api'))
})
