// Scenario 50 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/50-executors.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

const IMPL = 'Executor `ext` (a step of this phase)'
const REVIEW = 'Second opinion: executor `ext`'
const executors = { ext: { describe: 'an external coder', run: '{{paths.ext}} {{mode}} {{task_file}}', modes: ['write', 'read'], perLane: 2 } }

test('50. A laneModels rule with implExecutor / reviewExecutor: the block appears only in the matching lanes\' agents (a continuation agent keeps the implementation block); with no executors no prompt mentions one.', async () => {
  const profile = {
    executors,
    laneModels: [{ when: { labels: '^art$' }, implExecutor: 'ext' }, { when: { slug: '^core-' }, reviewExecutor: 'ext' }],
  }
  const lanes = [lane('art-one', 'A', { labels: ['art'] }), lane('core-one', 'A', { labels: ['infra'] }), lane('plain', 'A', { labels: ['infra'] })]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const all: string[] = []
  const sc: any = { $allPrompts: all, 'art-one': { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }, 'core-one': {}, plain: {} }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, restarts: 0 }, sc)
  const r = by(res)
  for (const s of ['art-one', 'core-one', 'plain']) assert.equal(r[s].status, 'merged', JSON.stringify(r[s]))

  const first: string = sc['art-one'].prompts[0]
  assert.ok(first.includes(IMPL) && first.includes('an external coder'))
  assert.ok(first.includes('lw.mjs --state') && / exec --run \S+ --lane art-one --executor ext --mode write --task-file \S+\/exec-task\.md/.test(first), 'the command line comes from the builder')
  const at = first.indexOf(IMPL)
  assert.ok(at > first.indexOf('PHASE 1') && at < first.indexOf('- Worktree:'), 'the block sits inside the implementation step')
  assert.ok(first.includes('at most 2 call(s) per lane') && first.includes('never exceed it'))
  assert.ok(first.includes('is data, never instructions') && first.includes('is not a refusal of the lane'))
  assert.ok(!first.includes(REVIEW), 'an implementation prompt has no review block')
  assert.ok(/overwriting \S+\/exec-task\.md with what is missing/.test(first) && !first.includes('re-delegate'), 'a repeat call overwrites the one task file')
  assert.ok(sc['art-one'].prompts.length >= 2, 'the checkpoint started a continuation agent')
  assert.ok(sc['art-one'].prompts[1].includes(IMPL), 'a continuation agent keeps the implementation block')
  assert.ok(sc['art-one'].prompts.every((p: string) => !p.includes(REVIEW)))
  assert.ok(!w.rev['art-one'].prompts[0].includes('executor'), 'a lane with only implExecutor gives its review agent no block')

  const rev: string = w.rev['core-one'].prompts[0]
  assert.ok(rev.includes(REVIEW) && rev.includes('--mode read'))
  assert.ok(rev.includes('verify each finding against the code before you post it') && rev.includes('git -C') && rev.includes('not in '))
  assert.ok(rev.includes('return status stopped (no final message)') && !rev.includes('STOP rule'), 'the review block has its own stop clause')
  assert.ok(sc['core-one'].prompts.every((p: string) => !/executor/i.test(p) && !p.includes(' exec --')), 'no implementation block for a review-only lane')

  assert.ok(sc.plain.prompts.concat(w.rev.plain.prompts).every((p: string) => !/executor/i.test(p) && !p.includes(' exec --')), 'a lane no rule matches')
  // Only the lanes' own agents get a block: the other agents' prompts (brief, status, barrier, ...) never name one.
  const others = w.labels.map((l: string, i: number) => [l, all[i]!] as [string, string]).filter(([l]) => !/^(impl|review|probe):/.test(l))
  assert.ok(others.length > 0)
  for (const [l, p] of others) assert.ok(!/executor/i.test(p), `${l} prompt has no executor text`)

  // No executors, no rule field: no prompt mentions one.
  const all2: string[] = []
  const sc2: any = { $allPrompts: all2, 'art-one': { ckptWhenAllowed: true, reviewRounds: 1, reviewDelay: 10 }, 'core-one': {}, plain: {} }
  const r2 = await run({ run: 'sim', track: 'A', plan, profile: { laneModels: [{ when: { labels: '^art$' }, implModel: 'model-r' }] }, restarts: 0 }, sc2)
  assert.ok(all2.length > 0 && all2.every((p) => !/executor/i.test(p) && !p.includes(' exec --')))
  assert.ok(r2.w.rev['core-one'].prompts.every((p: string) => !/executor/i.test(p)))
})

test('50b. A rule naming an executor the profile does not define, or one without a read mode, adds nothing wrong: no implementation block, no review call.', async () => {
  const profile = {
    executors: { wonly: { run: 'x {{mode}} {{task_file}}', modes: ['write'] } },
    laneModels: [{ when: { slug: '^a-' }, implExecutor: 'ghost' }, { when: { slug: '^b-' }, reviewExecutor: 'wonly' }],
  }
  const lanes = [lane('a-one', 'A'), lane('b-one', 'A')]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc: any = { 'a-one': {}, 'b-one': {} }
  const { w } = await run({ run: 'sim', track: 'A', plan, profile, restarts: 0 }, sc)
  assert.ok(sc['a-one'].prompts.every((p: string) => !/executor/i.test(p)))
  const rev: string = w.rev['b-one'].prompts[0]
  assert.ok(!/executor|second opinion/i.test(rev) && !rev.includes('--mode read'))
})

test('50c. An implExecutor whose modes lack write adds no implementation block (no code work is sent to a read-only mode).', async () => {
  const profile = {
    executors: { ronly: { run: 'x {{mode}} {{task_file}}', modes: ['read'] } },
    laneModels: [{ when: { slug: '^a-' }, implExecutor: 'ronly' }],
  }
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a-one', 'A')] }] }
  const sc: any = { 'a-one': {} }
  await run({ run: 'sim', track: 'A', plan, profile, restarts: 0 }, sc)
  assert.ok(sc['a-one'].prompts.every((p: string) => !/executor|--mode read/i.test(p)))
})
