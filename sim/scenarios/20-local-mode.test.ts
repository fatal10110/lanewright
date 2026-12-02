// Scenario 20 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/20-local-mode.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("20. local: no push, no PR, no GitHub review; the merge agent squashes with lw local-merge, and the run's base (an integration branch) is what lanes branch from.", async () => {
  const one = { tracks: ['A'], integrate: 'local', base: 'lanes/r1', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa: any = {}
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { a: sa })
  assert.equal(res[0].status, 'merged')
  const ip = sa.prompts[0]
  assert.ok(ip.includes('Never push') && ip.includes('no push and no PR') && !ip.includes('open ONE PR'))
  assert.ok(ip.includes('from lanes/r1,') && !ip.includes('origin/lanes/r1'), 'local lanes branch from the local base')
  assert.ok(ip.includes('"pr":0'))
  assert.ok(ip.includes('write nothing to GitHub') && !ip.includes('close it, leave it out of "Closes"'), 'a local run writes nothing to GitHub')
  for (const gh of ['comment the question on the issue', 'commenting the blocker on the issue', 'section of the PR body', '"Closes #n"']) assert.ok(!ip.includes(gh), 'local run told: ' + gh)
  assert.ok(ip.includes('"Decisions" section of the lane worklog') && ip.includes('send blocked with the question in its reason'))
  assert.ok(ip.includes('Report the checks you ran and their results in the lane worklog'), 'local default checks text')
  const rp = w.rev.a.prompts[0]
  assert.ok(rp.includes('the review lives only in the round file') && !rp.includes('post one GitHub review'))
  const mscen: any = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, mscen)
  const mp = mscen.$mergePrompts[0]
  assert.ok(mp.includes(' local-merge --run sim --lane a --head <head>') && !mp.includes('pr-state'))
  assert.ok(mp.includes('Gates: this lane has none'), 'local mode has no default CI gate')
})
