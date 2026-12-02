// Scenario 27 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/27-lane-placeholders.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane } from '../harness.ts'

test("27. Lane placeholders are filled in every profile text, and every {slug} of a branch template.", async () => {
  const profile = {
    branch: 'lanes/{slug}/{slug}',
    commitTrailer: 'Lane: {{slug}}', prFooter: 'from {{branch}}',
    text: { pr: 'Title "{{slug}}: …".', implOverrides: '- worklog {{lane_dir}}', reviewOverrides: '- review in {{review_worktree}}', stopTools: 'tool in {{worktree}} stops.' },
  }
  const one = { tracks: ['A'], env: '- env for {{slug}}', exclusions: 'nothing of {{slug}}', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa: any = {}
  const { w } = await run({ run: 'sim', track: 'A', plan: one, profile, brief: false }, { a: sa })
  for (const pr of [sa.prompts[0], w.rev.a.prompts[0]]) assert.ok(!/\{\{\w+\}\}/.test(pr), 'no placeholder left: ' + (pr.match(/\{\{\w+\}\}/) || [])[0])
  assert.ok(sa.prompts[0].includes('Your commit trailer: Lane: a') && sa.prompts[0].includes('from lanes/a/a'))
  assert.ok(sa.prompts[0].includes('Title "a: …".') && sa.prompts[0].includes('env for a') && sa.prompts[0].includes('nothing of a'))
  assert.ok(sa.prompts[0].includes('--branch lanes/a/a'), 'every {slug} of the template')
})
