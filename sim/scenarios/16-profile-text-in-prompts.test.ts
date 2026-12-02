// Scenario 16 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/16-profile-text-in-prompts.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run } from '../harness.ts'

test("16. Profile text reaches the prompts: checks, env, lane-matched text, tasks, skills, commit trailer, helpers and placeholders; a lane of tasks without issues runs like any other.", async () => {
  const profile = {
    text: {
      checks: '- Run `make test-one PKG=<pkg>` in {{worktree}}.',
      env: '- Path map: core code in src/core/ of {{repo}}; references in {{ref}}.',
      brief: '3. Find the handler for each command.',
      lanes: [{ when: { milestone: '^M9\\b' }, text: 'ENGINE RULES for {{slug}}.' }],
      stopTools: 'look.py prints ### STOP.',
    },
    skills: { dir: '/repo/.claude/skills', implement: 'impl-skill', review: 'review-skill' },
    commitTrailer: 'Co-Authored-By: Bot <bot@example.com>',
    paths: { ref: '/refs' },
    models: { merge: 'cheap', coord: 'cheap' },
  }
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [
    { slug: 'eng', track: 'A', issues: [7], milestone: 'M9 - engine' },
    { slug: 'tsk', track: 'A', tasks: ['add retries to the uploader', 'document the retry policy'] }] }] }
  const sa: any = {}
  const sb: any = {}
  const { res, w } = await run({ run: 'sim', track: 'A', plan: two, profile, brief: false }, { eng: sa, tsk: sb })
  assert.ok(res.every((r: any) => r.status === 'merged'), JSON.stringify(res))
  const ip = sa.prompts[0]
  assert.ok(ip.includes('make test-one PKG=<pkg>` in /repo-worktrees/wf-eng'), 'checks text, lane placeholders filled')
  assert.ok(ip.includes('core code in src/core/ of acme/widgets; references in /refs.'), 'env text and profile paths')
  assert.ok(ip.includes('ENGINE RULES for eng.'), 'lane text whose when matches')
  assert.ok(!sb.prompts[0].includes('ENGINE RULES'), 'lane text whose when does not match')
  assert.ok(ip.includes('/repo/.claude/skills/impl-skill/SKILL.md'), 'implement skill')
  assert.ok(w.rev.eng.prompts[0].includes('/repo/.claude/skills/review-skill/SKILL.md'), 'review skill')
  assert.ok(ip.includes('Your commit trailer: Co-Authored-By: Bot <bot@example.com>'))
  assert.ok(ip.includes('look.py prints ### STOP.'))
  assert.ok(ip.includes('- researcher: one batched investigation. At most 1 per lane'), 'helper list')
  assert.ok(ip.includes('--state /repo-worktrees/.lanewright'), 'tool commands carry the state dir')
  assert.ok(sb.prompts[0].includes('TASKS') && sb.prompts[0].includes('2. document the retry policy'), 'tasks block')
  for (const pr of [ip, sb.prompts[0], w.rev.eng.prompts[0]]) assert.ok(!/\{\{\w+\}\}/.test(pr), 'no placeholder left unfilled')
  assert.equal(w.models.find(([l]) => l.startsWith('watch:'))![1], 'cheap', 'profile models apply')
  assert.equal(w.models.find(([l]) => l.startsWith('impl:'))![1], null, 'roles the profile does not name run on the session model')
})
