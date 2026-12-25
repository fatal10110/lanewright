// Golden prompts: every prompt function of the engine called with fixed inputs, one file per run
// shape in tests/golden/. The prompts are pure functions of (run config, lane, ...), so the output
// is the same on every run; tests/cli/engine-golden.test.ts compares it with the files, and
// `node --import tsx scripts/capture-golden.ts` rewrites them after a deliberate prompt change.
import { buildConfig, type RunConfig } from '../../src/engine/context.ts'
import { briefPrompt, implPrompt, implResume, reviewerPrompt, reviewerResume } from '../../src/engine/prompts/lane.ts'
import { deliverPrompt, helperPrompt, mergePrompt, retirePrompt, takePrompt } from '../../src/engine/prompts/broker.ts'
import {
  barrierPrompt, claimPrompt, deliverFinalPrompt, giveUpPrompt, implWatchPrompt, laneEndPrompt, laneReportPrompt, retryDrainPrompt, statusPrompt, stopPrompt, watchPrompt, workerFinishPrompt,
  laneDefPrompt,
  workerStartPrompt,
} from '../../src/engine/prompts/coord.ts'

export const SEP = (title: string) => `\n======== ${title} ========\n`

const PROFILE = {
  repo: 'acme/widgets', root: '/repo', worktrees: '/repo-worktrees', state: '/repo-worktrees/.lanewright', cli: '/plugin/cli/lw.mjs',
  base: 'main', branch: 'wf/{slug}', toolsDir: '/plugin/tools', paths: { docs: '/repo/docs' },
  helpers: {
    lookup: { describe: 'one exact fact in {{repo}}.' },
    researcher: { describe: 'one batched investigation.', perLane: 1 },
    scout: { describe: 'locate code (read-only).', role: 'scout' },
    runner: { describe: 'run scoped commands.', role: 'runner', task: 'Run the command the question names in {{root}} and report the result.' },
  },
  text: {
    checks: '- Run `make test` in {{worktree}} before every push.', env: '- Tools live in {{tools}}; docs in {{docs}}.',
    pr: 'Title: imperative, under 70 characters.', implement: '- Follow {{docs}}/rules.md.', conflict: 'Regenerate lockfiles.',
    brief: '3. Code anchors in {{worktree}}.', review: 'Check {{docs}}/rules.md.', merge: 'Tell {{repo}} watchers.',
    stopTools: 'Hooks print STOP too.', implOverrides: '- Never ask the user.', reviewOverrides: '- Never approve your own PR.',
    lanes: [{ when: { milestone: '^M14' }, text: 'Milestone 14 lane {{slug}} on {{branch}} in {{lane_dir}}.' }],
  },
  skills: { dir: '/repo/.claude/skills', implement: 'implement-issue', fixComments: 'fix-pr-comments', review: 'review-implementation' },
  gates: ['ci', 'threads', { name: 'unit', kind: 'local', when: { milestone: '^M14' } }],
  commitTrailer: 'Co-Authored-By: Lane Agent <lanes@example.com>', prFooter: 'Generated for {{repo}}.',
}

const laneA = {
  slug: 'alpha', track: 't1', issues: [11, 12], milestone: 'M14 - parser', note: 'Parser rewrite.', hot: ['lock'], touches: ['src/parser/', 'tests/parser/'],
  tasks: ['Add the tokenizer.', 'Port the tests.'],
}
const laneB = { slug: 'beta', track: 't2', issues: [13], deps: ['alpha'], milestone: 'M15 - docs', branch: 'feature/beta', gates: ['unit'] }

type Shape = { name: string, args: any, lane: any }
export const SHAPES: Shape[] = [
  // Waves and tracks, squash merges, every profile text block, skills and helpers.
  {
    name: 'waves-squash',
    args: {
      run: 'r1', epoch: '2', role: 'track', track: 't1', profile: PROFILE,
      plan: { tracks: ['t1', 't2'], waves: [{ name: '1', lanes: [laneA, laneB] }], exclusions: 'PR #5.', env: '- Plan env for {{run}}.' },
    },
    lane: { wave: '1', ...laneA },
  },
  // A dependency graph run on one worker, landing locally: no remote, no PRs, no text blocks.
  {
    name: 'graph-local',
    args: {
      run: 'r2', role: 'worker', worker: 'w2', workers: ['w1', 'w2'], retry: ['beta'], maxRounds: 5, reviewCiFixes: false,
      profile: { ...PROFILE, helpers: {}, text: {}, skills: {}, gates: undefined, commitTrailer: '', prFooter: '' },
      plan: { integrate: 'local', base: 'integration', lanes: [laneA, laneB] },
    },
    lane: { wave: '-', ...laneB },
  },
  // pr-only, an owner-approval gate on the lane, a per-model commit trailer.
  {
    name: 'pr-only-owner',
    args: {
      run: 'r3', role: 'track', track: 't2', models: { impl: 'big' },
      profile: {
        ...PROFILE, integrate: 'pr-only', commitTrailers: { big: 'Co-Authored-By: Big Agent <big@example.com>' },
        gates: ['ci', { name: 'owner', kind: 'owner-approval', when: { slug: '^beta$' } }],
      },
      plan: { tracks: ['t1', 't2'], waves: [{ lanes: [laneA, laneB] }] },
    },
    lane: { wave: '1', ...laneB },
  },
]

const BRIEF = '# LANE BRIEF fixture\n- src/parser.ts:10 the entry point.'

/** Every prompt of one run shape, in a fixed order: [title, text]. */
export function prompts(c: RunConfig, L: any): Array<[string, string]> {
  const ev = { id: `${L.slug}-review-1`, type: 'merge', from: `${L.slug}/review` }
  return [
    ['implPrompt(first agent, brief, checkpoints left)', implPrompt(c, L, null, BRIEF, true)],
    ['implPrompt(resumed, no checkpoints left)', implPrompt(c, L, implResume(c, L, 'The previous agent stopped.'), null, false)],
    ['briefPrompt', briefPrompt(c, L)],
    ['reviewerPrompt(first agent)', reviewerPrompt(c, L, null, c.MAX_ROUNDS)],
    ['reviewerPrompt(plan with a base fix)', reviewerPrompt({ ...c, BASE_FIX: true }, L, null, c.MAX_ROUNDS)],
    ['reviewerPrompt(resumed, retried lane)', reviewerPrompt(c, L, reviewerResume(c, L, 'The previous agent stopped.'), c.MAX_ROUNDS + 3)],
    ['watchPrompt(first watch)', watchPrompt(c, L, true)],
    ['watchPrompt(later)', watchPrompt(c, L, false)],
    ['deliverFinalPrompt', deliverFinalPrompt(c, L, { reason: 'merged', merge_sha: "it's-abc123" })],
    ['implWatchPrompt', implWatchPrompt(c, L)],
    ['laneEndPrompt(merged)', laneEndPrompt(c, L, { reason: 'merged', merge_sha: "it's-abc123" })],
    ['laneEndPrompt(not merged)', laneEndPrompt(c, L, { reason: 'ready' })],
    ['giveUpPrompt', giveUpPrompt(c, L)],
    ['retryDrainPrompt', retryDrainPrompt(c, L)],
    ['statusPrompt', statusPrompt(c)],
    ['barrierPrompt(wave 0)', barrierPrompt(c, 0, false)],
    ['barrierPrompt(last wave)', barrierPrompt(c, 1, true)],
    ['barrierPrompt(last wave, outcomes)', barrierPrompt(c, 1, true, [{ slug: 'beta', status: 'skipped', notes: 'deps not merged: alpha' }, { slug: 'gamma', status: 'failed', notes: "Error: it's\nbroken" }])],
    ['claimPrompt(first claim)', claimPrompt(c, [], c.WAIT_CALLS, [])],
    ['claimPrompt(with done and holding)', claimPrompt(c, ['alpha=merged', 'gamma=failed'], 1, ['beta'])],
    ['claimPrompt(with a final)', claimPrompt(c, ['alpha=merged'], c.WAIT_CALLS, [], [{ slug: 'alpha', data: { reason: 'merged', merge_sha: "it's-abc123" } }])],
    ['claimPrompt(with two finals and holding)', claimPrompt(c, ['alpha=stalled', 'gamma=failed'], 1, ['beta'],
      [{ slug: 'alpha', data: { reason: 'stalled' } }, { slug: 'gamma', data: { reason: 'failed' } }])],
    ['claimPrompt(base fix beyond held lanes)', claimPrompt(c, [], c.WAIT_CALLS, ['beta'], [], true)],
    ['laneDefPrompt', laneDefPrompt(c, L.slug)],
    ['workerStartPrompt', workerStartPrompt(c)],
    ['workerFinishPrompt', workerFinishPrompt(c)],
    ['workerFinishPrompt(record only)', workerFinishPrompt(c, { done: ['beta=merged'] })],
    ['workerFinishPrompt(final, record)', workerFinishPrompt(c, { finals: [{ slug: 'beta', data: { reason: 'failed' } }], done: ['beta=failed'] })],
    ['laneReportPrompt(final, record)', laneReportPrompt(c, { finals: [{ slug: 'beta', data: { reason: 'merged', merge_sha: "it's-abc123" } }], done: ['beta=merged'] })],
    ['stopPrompt', stopPrompt(c)],
    ['takePrompt(first take)', takePrompt(c, 'merge', true, false, [], [])],
    ['takePrompt(merger, watching for helper requests)', takePrompt(c, 'merge', false, false, ['7'], [], true)],
    ['takePrompt(later, acked and requeued)', takePrompt(c, 'helper', false, false, ['7', '8'], ['5'])],
    ['takePrompt(confirm stop)', takePrompt(c, 'merge', false, true, [], [])],
    ['helperPrompt(describe)', helperPrompt(c, { id: 'q1', type: 'lookup', from: `${L.slug}/impl` })],
    ['helperPrompt(task)', helperPrompt(c, { id: 'q2', type: 'runner', from: `${L.slug}/review` })],
    ['deliverPrompt', deliverPrompt(c, 'q1', 'The answer: src/parser.ts:10.')],
    ['retirePrompt', retirePrompt(c, 'merge', 'the merge broker reached the agent limit (900 of 1000): relaunch it with the same epoch')],
    ['mergePrompt(merge)', mergePrompt(c, ev, L, 'merge')],
    ['mergePrompt(gate)', mergePrompt(c, ev, L, 'gate')],
    ['mergePrompt(owner)', mergePrompt(c, { ...ev, from: `${L.slug}/owner` }, L, 'owner')],
  ]
}

/** The golden files: tests/golden/prompts-<shape>.txt -> text. */
export function goldenFiles(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const s of SHAPES) {
    const c = buildConfig(s.args, () => {})
    files[`prompts-${s.name}.txt`] = prompts(c, s.lane).map(([t, p]) => SEP(t) + p).join('').slice(1) + '\n'
  }
  return files
}
