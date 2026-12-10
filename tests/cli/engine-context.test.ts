// The run context (src/engine/context.ts): built once per run from args + profile, holding every
// value that changes during the run; no engine module keeps state of its own.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildContext, type RunConfig } from '../../src/engine/context.ts'
import { statusPrompt, workerFinishPrompt } from '../../src/engine/prompts/coord.ts'
import { withHot } from '../../src/engine/sync.ts'
import type { Runtime } from '../../src/engine/runtime.ts'

const ENGINE = fileURLToPath(new URL('../../src/engine/', import.meta.url))
const PROFILE = { repo: 'acme/widgets', root: '/repo', worktrees: '/wt', state: '/wt/.lanewright', cli: '/plugin/cli/lw.mjs' }
const lanes = [{ slug: 'a', track: 't1', hot: ['lock', 'db'] }, { slug: 'b', track: 't1', hot: ['lock'] }]
const ARGS = { run: 'r1', role: 'track', track: 't1', profile: PROFILE, plan: { tracks: ['t1'], waves: [{ lanes }] } }

function runtime(logs: string[] = []): Runtime {
  return { agent: async () => null, parallel: async (t) => Promise.all(t.map((f) => f())), log: (m) => { logs.push(m) }, phase: () => {} }
}

test('each run gets its own state: two contexts share nothing that changes', () => {
  const rt = runtime()
  const a = buildContext(ARGS, rt)
  const b = buildContext(ARGS, rt)
  a.STOPPING = true
  a.RETAKE.add('q1')
  a.AGENTS.n += 5
  a.AT.coord = []
  assert.equal(b.STOPPING, false)
  assert.equal(b.RETAKE.size, 0)
  assert.equal(b.AGENTS.n, 0)
  assert.equal(a.AGENT_LIMIT, 1000)
  // The helper broker the merger starts is a copy of its context: the count is one object, shared.
  assert.equal({ ...a, RETAKE: new Set<string>() }.AGENTS, a.AGENTS)
  assert.deepEqual(b.AT.coord, ['lanewright:lw-coord', 'lw-coord'])
  assert.notEqual(a.hotLocks.lock, b.hotLocks.lock)
  assert.deepEqual(Object.keys(a.hotLocks).sort(), ['db', 'lock'])
  assert.equal(a.rt, rt)
})

test('withHot runs lanes of one hot group one at a time', async () => {
  const ctx = buildContext(ARGS, runtime())
  const order: string[] = []
  let release!: () => void
  const first = withHot(ctx, ['lock', 'db'], () => new Promise<void>((r) => { order.push('a start'); release = () => { order.push('a end'); r() } }))
  const second = withHot(ctx, ['lock'], async () => { order.push('b') })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, ['a start'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(order, ['a start', 'a end', 'b'])
})

test('agentTypes: an empty list lets a role run on the default subagent', () => {
  const ctx = buildContext({ ...ARGS, profile: { ...PROFILE, agentTypes: { scout: [], merge: 'my-merger' } } }, runtime())
  assert.deepEqual([...ctx.DEFAULT_OK], ['scout'])
  assert.deepEqual(ctx.AT.merge, ['my-merger'])
  assert.deepEqual(ctx.TRIED.merge, ['my-merger'])
})

test('gates: CI by default, none in a local run, names filled in from kinds', () => {
  assert.deepEqual(buildContext(ARGS, runtime()).GATES, [{ name: 'ci', kind: 'ci' }])
  assert.deepEqual(buildContext({ ...ARGS, profile: { ...PROFILE, integrate: 'local' } }, runtime()).GATES, [])
  const g = buildContext({ ...ARGS, profile: { ...PROFILE, gates: ['threads', { kind: 'local', when: { slug: 'a' } }] } }, runtime()).GATES
  assert.deepEqual(g.map((x: any) => [x.name, x.kind]), [['threads', 'threads'], ['local', 'local']])
})

test('the arguments are checked when the context is built', () => {
  const bad: Array<[any, RegExp]> = [
    [{ ...ARGS, run: undefined }, /args.run is required/],
    [{ ...ARGS, profile: { ...PROFILE, cli: '/plugin/cli/old.py' } }, /Python CLI/],
    [{ ...ARGS, profile: { ...PROFILE, repo: 'widgets' } }, /owner\/name/],
    [{ ...ARGS, profile: { ...PROFILE, integrate: 'rebase' } }, /integrate must be/],
    [{ ...ARGS, track: 't9' }, /not in plan.tracks/],
    [{ ...ARGS, role: 'worker' }, /dependency-graph plan/],
    [{ ...ARGS, plan: { tracks: ['t1'], waves: [{ lanes: [{ slug: 'Bad_Slug' }] }] } }, /bad lane slug/],
    [{ ...ARGS, epoch: 'a b' }, /simple names/],
  ]
  for (const [args, re] of bad) assert.throws(() => buildContext(args, runtime()), re)
  const logs: string[] = []
  buildContext({ ...ARGS, slots: 2, lanesPerTrack: 3 }, runtime(logs))
  assert.match(logs[0] ?? '', /3 lanes need 6 agent slots but slots=2/)
})

test('a prompt is a pure function: a hand-built context is enough', () => {
  const c = { MB: 'node /p/lw.mjs --state /s', RUN: 'r9', EPOCH: '3', TRACK: 'w2' } as RunConfig
  assert.equal(statusPrompt(c), 'Run exactly this Bash command (timeout 600000) and return its "lines" array verbatim: node /p/lw.mjs --state /s status --run r9')
  assert.match(workerFinishPrompt(c), /lw\.mjs --state \/s finish-track --run r9 --epoch 3 --track w2\n/)
})

test('no engine module keeps run state: no export let, no setters, prompts read no runtime or mutable state', () => {
  const files = readdirSync(ENGINE, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))
  for (const f of files) {
    const src = readFileSync(join(ENGINE, f), 'utf8')
    assert.doesNotMatch(src, /^export let\b|^let\b|^var\b/m, `${f} has a module-level binding`)
    assert.doesNotMatch(src, /\b(setStopping|setRuntime|initContext|initHotLocks)\b/, f)
    assert.doesNotMatch(src, /^(export )?const hotLocks\b/m, f)
    if (f.startsWith('prompts')) {
      assert.doesNotMatch(src, /runtime\.ts|\bctx\.rt\b|\bSTOPPING\b|\bRETAKE\b|\bhotLocks\b|\bAT\[/, `${f} reads runtime or run state`)
      assert.doesNotMatch(src, /\$\{MB\} [a-z-]+ --/, `${f} writes an lw command by hand instead of using lw.ts`)
    }
  }
})
