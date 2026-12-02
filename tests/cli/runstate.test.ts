// The run state commands (Phase 1b): the lock sites under contention, the lock budget, and the
// CLI paths the Python tests do not reach. Behavior parity is checked by the Python tests, run
// against the Node CLI with LW_CLI="node cli/lw.mjs".
import './quiet-sqlite.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

const { main } = await import('../../src/cli/main.ts')
const { LockTimeoutError } = await import('../../src/cli/lock.ts')
const { LockBudget } = await import('../../src/cli/wait.ts')

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WORKER = fileURLToPath(new URL('./cli-worker.ts', import.meta.url))
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-runstate-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

type Result = { code: number, stdout: string, stderr: string }

async function run(argv: string[], handlers?: Parameters<typeof main>[1]['handlers']): Promise<Result> {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    io: { stdout: (t) => { stdout += t }, stderr: (t) => { stderr += t } },
    env: { LW_POLL: '0.05' }, cwd: tmp, cliPath: join(ROOT, 'cli', 'lw.mjs'), ...(handlers ? { handlers } : {}),
  })
  return { code, stdout, stderr }
}

/** Run `calls` in a child process; resolves with one result per call. */
function worker(calls: string[][]): Promise<Result[]> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', WORKER, JSON.stringify(calls)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('error', reject)
    p.on('exit', (code) => {
      if (code !== 0) reject(new Error(`worker exited ${code}: ${err}`))
      else resolve(out.trim().split('\n').map((l) => JSON.parse(l) as Result))
    })
  })
}

const stateDir = (name: string) => {
  const d = join(tmp, name)
  mkdirSync(d, { recursive: true })
  return d
}

test('concurrent sends lose and duplicate no sequence number', async () => {
  const st = stateDir('contention')
  const W = 8
  const N = 25
  const jobs = Array.from({ length: W }, (_, w) => worker(Array.from({ length: N }, (_, i) =>
    ['--state', st, 'send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'k', '--data', JSON.stringify({ w, i })])))
  const results = (await Promise.all(jobs)).flat()
  assert.ok(results.every((r) => r.code === 0), JSON.stringify(results.find((r) => r.code !== 0)))
  const seqs = results.map((r) => (JSON.parse(r.stdout) as { seq: number }).seq).sort((x, y) => x - y)
  assert.deepEqual(seqs, Array.from({ length: W * N }, (_, i) => i + 1))
  const box = join(st, 'r', 'lanes', 'a', 'box', 'review')
  assert.equal(readFileSync(join(box, '.seq'), 'utf8'), String(W * N))
  const sent = readdirSync(box).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(box, n), 'utf8')) as { data: { w: number, i: number } })
  assert.equal(new Set(sent.map((m) => `${m.data.w}/${m.data.i}`)).size, W * N)
})

test('send --set nests the lane state lock inside the box lock; a drained number is never reused', async () => {
  const st = stateDir('nesting')
  const base = ['--state', st, 'send', '--run', 'r', '--lane', 'a', '--box', 'impl', '--kind', 'review']
  // Leftover Python lock files are never in the way.
  mkdirSync(join(st, 'r', 'lanes', 'a', 'box', 'impl'), { recursive: true })
  writeFileSync(join(st, 'r', 'lanes', 'a', '.state.lock'), '')
  writeFileSync(join(st, 'r', 'lanes', 'a', 'box', 'impl', '.seq.lock'), '')
  assert.equal((await run([...base, '--set', 'stage=review', 'round=2'])).stdout, '{"seq": 1}\n')
  const state = JSON.parse(readFileSync(join(st, 'r', 'lanes', 'a', 'state.json'), 'utf8')) as Record<string, unknown>
  assert.deepEqual([state.stage, state.round, state.lane], ['review', 2, 'a'])
  assert.equal((await run(['--state', st, 'drain', '--run', 'r', '--lane', 'a', '--box', 'impl'])).stdout, '{"drained": 1}\n')
  assert.equal((await run(base)).stdout, '{"seq": 2}\n')
  assert.deepEqual(readdirSync(join(st, 'r', 'lanes', 'a', 'box', 'impl')).filter((n) => /^\d/.test(n)).sort(), ['000001.drained', '000002.json'])
})

test('concurrent claims hand each lane to one worker only', async () => {
  const st = stateDir('claims')
  mkdirSync(join(st, 'r'), { recursive: true })
  const lanes = Array.from({ length: 6 }, (_, i) => ({ slug: `l${i}`, issues: [i + 1] }))
  writeFileSync(join(st, 'r', 'plan.json'), JSON.stringify({ lanes }))
  const claim = (w: string) => ['--state', st, 'claim', '--run', 'r', '--worker', w, '--holding', '-', '--wait', '0']
  // Three workers claim at once, twice each (the second time holding every lane, so a worker's
  // first lane is not offered back to it): six distinct lanes.
  const results = (await Promise.all(['w1', 'w2', 'w3'].map((w) => worker([claim(w), [...claim(w).slice(0, -4), '--holding', 'l0,l1,l2,l3,l4,l5', '--wait', '0']])))).flat()
  const got = results.map((r) => JSON.parse(r.stdout) as { lane?: string }).map((r) => r.lane).filter(Boolean)
  assert.equal(got.length, 6, JSON.stringify(results))
  assert.equal(new Set(got).size, 6)
})

test('the lock budget: 60 s without --wait, the call\'s --wait up to 570 s, never under the floor', () => {
  const near = (ms: number, want: number) => Math.abs(ms - want) < 1000
  assert.ok(near(new LockBudget().ms(), 60_000))
  assert.ok(near(new LockBudget(0).ms(), 60_000))
  assert.ok(near(new LockBudget(300).ms(), 300_000))
  assert.ok(near(new LockBudget(10_000).ms(), 570_000))
  assert.ok(new LockBudget(Number.NaN).ms() >= 5_000)
})

test('a lock held too long: the message on stderr, exit 1', async () => {
  const r = await run(['--state', tmp, 'status', '--run', 'r'], { status: async () => { throw new LockTimeoutError('/x/.seq.lock') } })
  assert.deepEqual(r, { code: 1, stdout: '', stderr: 'lock /x/.seq.lock held too long\n' })
})

test('agents lists without a state dir; installing into the project needs one', async () => {
  const listed = await run(['agents'])
  assert.equal(listed.code, 0, listed.stderr)
  const rows = JSON.parse(listed.stdout) as { agents: { name: string }[], dir: string }
  assert.equal(rows.dir, join(ROOT, 'agents'))
  assert.equal(rows.agents.length, 8)
  const noState = await run(['agents', '--install'])
  assert.equal(noState.code, 1)
  assert.match(noState.stderr, /--state \(or LW_STATE\) is required/)
  const dest = join(tmp, 'agents-dest')
  const inst = await run(['agents', '--install', '--dir', dest])
  assert.equal(inst.code, 0, inst.stderr)
  assert.equal((JSON.parse(inst.stdout) as { installed: string[] }).installed.length, 8)
  const rec = readFileSync(join(dest, '.lanewright-agents.json'), 'utf8')
  assert.match(rec, /^\{\n "lw-brief\.md": "[0-9a-f]{64}",\n/)
  const noProfile = await run(['--state', stateDir('agents-noprofile'), 'agents', '--install'])
  assert.equal(noProfile.code, 1)
  assert.match(noProfile.stderr, /no profile\.json in .*: run `lw profile --write` first/)
})

test('state writes sorted keys, prints the merged state, and status lists every lane in slug order', async () => {
  const st = stateDir('status')
  const set = (lane: string, ...kv: string[]) => run(['--state', st, 'state', '--run', 'r', '--lane', lane, '--set', ...kv])
  const r = await set('b', 'status=active', 'pr=12', 'stage=review')
  assert.deepEqual(Object.keys(JSON.parse(r.stdout) as object), ['lane', 'status', 'pr', 'stage', 'updated'])
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(st, 'r', 'lanes', 'b', 'state.json'), 'utf8')) as object),
    ['lane', 'pr', 'stage', 'status', 'updated'])
  await set('a', 'round=3')
  assert.equal((await run(['--state', st, 'status', '--run', 'r'])).stdout, '{"lines": ["a|active|||3", "b|active|review|12|"]}\n')
})
