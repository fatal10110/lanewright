// Scenario 47 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/47-advisor-rule.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

const NO = 'do not call the advisor tool'
const TEXT = 'Consult on the data model only.'

test('47. A laneModels rule with an advisor: the matching lane\'s first implementation agent consults once, early; every other agent is told not to call it; with no advisor rule no prompt changes.', async () => {
  const profile = { laneModels: [{ when: { labels: '^quest$' }, implModel: 'model-r', advisor: TEXT }] }
  const lanes = [lane('quest', 'A', { labels: ['quest'] }), lane('plain', 'A', { labels: ['infra'] })]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const all: string[] = []
  const sc: any = { $allPrompts: all, quest: { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }, plain: {} }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, restarts: 0 }, sc)
  const r = by(res)
  for (const s of ['quest', 'plain']) assert.equal(r[s].status, 'merged', JSON.stringify(r[s]))

  const first: string = sc.quest.prompts[0]
  assert.ok(first.includes(TEXT), 'the matching lane\'s first agent carries the project text')
  assert.ok(first.includes('after you read the brief and the code you will change, and before your first edit, call the advisor tool once'))
  assert.ok(first.includes('Call it a second time only when you are stuck'))
  assert.ok(!first.includes(NO))
  assert.ok(first.includes('never before the first push or before declaring done'), 'the timing frame rules out the first push')
  assert.ok(first.includes('If no advisor tool is available to you, skip it'))
  assert.ok(first.includes('`advisor: consulted` or `advisor: not available`'), 'the worklog records the outcome')
  assert.ok(!first.includes('may be listed'), 'no hedge')
  // The consult is a step of PHASE 1, not part of the trailing rules block.
  const at = first.indexOf('- Advisor (a step of this phase)')
  assert.ok(at > first.indexOf('PHASE 1') && at < first.indexOf('- Worktree:'), 'the consult sits inside the implementation step')
  assert.equal(first.split('Advisor').length - 1, 1, 'the advisor is named once, in the step')
  assert.ok(sc.quest.prompts.length >= 2, 'the checkpoint started a continuation agent')
  const resumed: string = sc.quest.prompts[1]
  assert.ok(resumed.includes(NO) && !resumed.includes(TEXT), 'a continuation agent must not consult')
  assert.ok(!resumed.includes('advisor: consulted') && !resumed.includes('a step of this phase'), 'a continuation agent has no consult step')
  assert.ok(!sc.plain.prompts[0].includes(TEXT) && sc.plain.prompts[0].includes(NO), 'a lane no rule matches is told not to call it')
  assert.ok(sc.plain.prompts.every((p: string) => p.includes(NO)))

  assert.ok(w.rev.quest.prompts[0].includes(NO) && !w.rev.quest.prompts[0].includes(TEXT), 'the review agent is told not to call it')
  assert.ok(w.rev.plain.prompts[0].includes(NO))
  const others = w.labels.map((l: string, i: number) => [l, all[i]!] as [string, string]).filter(([l]) => !/^(impl|review|probe):/.test(l))
  assert.ok(others.length > 0)
  for (const [l, p] of others) assert.ok(p.includes(NO), `${l} prompt carries the advisor line`)
  assert.ok(['status', 'brief:', 'watch:', 'implwatch:', 'barrier:'].every(pre => others.some(([l]) => l.startsWith(pre))))

  // No rule declares an advisor: no prompt mentions it.
  const all2: string[] = []
  const sc2: any = { $allPrompts: all2, quest: { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }, plain: {} }
  const r2 = await run({ run: 'sim', track: 'A', plan, profile: { laneModels: [{ when: { labels: '^quest$' }, implModel: 'model-r' }] }, restarts: 0 }, sc2)
  assert.ok(sc2.quest.prompts.concat(sc2.plain.prompts, r2.w.rev.quest.prompts, all2).every((p: string) => !/advisor/i.test(p)))
})
