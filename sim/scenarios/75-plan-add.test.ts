// Scenario 75 of the simulation (run alone with
// node --import tsx --test sim/scenarios/75-plan-add.test.ts): lanes added to a running run (#168).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../../src/cli/main.ts'
import { PROFILE, engine, world } from '../harness.ts'

const CLI = fileURLToPath(new URL('../../cli/lw.mjs', import.meta.url))
const launch = { lanes: [{ slug: 'a', issues: [1] }] }
const added = { slug: 'b', issues: [2], deps: ['a'] }

// One worker with the run's launch plan; `onImpl` runs when a lane's implementation agent starts.
async function worker(s: any, onImpl: (slug: string) => void = () => {}) {
  const w = world(6, s)
  const order: string[] = []
  const agent: typeof w.agent = async (prompt, opts) => {
    const label = String(opts?.label)
    if (label.startsWith('impl:')) { order.push(`start ${label.slice(5)}`); onImpl(label.slice(5)) }
    const res = await w.agent(prompt, opts)
    if (label.startsWith('review:')) order.push(`reviewed ${label.slice(7)}`)
    return res
  }
  const args = { run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan: launch, profile: PROFILE, epoch: '1' }
  const rs = await engine()(args, agent, w.parallel, () => {}, () => {})
  return { rs, order }
}

test('75. A lane added while its dep still runs waits for it, and runs in the same epoch.', async () => {
  const s: any = { $plan: structuredClone(launch), a: {}, b: {} }
  const { rs, order } = await worker(s, (slug) => { if (slug === 'a' && s.$plan.lanes.length === 1) s.$plan.lanes.push(added) })
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['a', 'merged'], ['b', 'merged']])
  assert.ok(order.indexOf('start b') > order.indexOf('reviewed a'), order.join(', '))
})

async function cli(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'lw-add-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const state = join(tmp, 'state')
  mkdirSync(join(state, 'sim'), { recursive: true })
  writeFileSync(join(state, 'profile.json'), JSON.stringify(PROFILE))
  const planFile = join(state, 'sim', 'plan.json')
  writeFileSync(planFile, JSON.stringify(launch))
  const lw = async (...argv: string[]) => {
    let stdout = '', stderr = ''
    const code = await main(['--state', state, ...argv], { io: { stdout: x => { stdout += x }, stderr: x => { stderr += x } }, env: {}, cwd: tmp, cliPath: CLI })
    assert.equal(code, 0, stdout + stderr)
    return JSON.parse(stdout)
  }
  return { tmp, planFile, lw }
}

test('75b. A lane added after the last worker finished is reported with what to relaunch, and the relaunch has it.', async (t) => {
  // The first launch ran its one lane to the end.
  const { rs } = await worker({ $plan: structuredClone(launch), a: {} })
  assert.deepEqual(rs.map((r: any) => r.status), ['merged'])
  // What that worker left in the run's state.
  const { tmp, planFile, lw } = await cli(t)
  await lw('release-worker', '--run', 'sim', '--worker', 'w1', '--epoch', '1')
  assert.equal((await lw('claim', '--run', 'sim', '--worker', 'w1', '--epoch', '1', '--wait', '0')).lane, 'a')
  await lw('claim', '--run', 'sim', '--worker', 'w1', '--epoch', '1', '--done', 'a=merged', '--record-only')
  await lw('finish-track', '--run', 'sim', '--track', 'w1', '--epoch', '1')

  const file = join(tmp, 'b.json')
  writeFileSync(file, JSON.stringify([added]))
  assert.equal((await lw('plan', 'add', '--run', 'sim', file)).relaunch.epoch, '2')
  assert.deepEqual((await lw('status', '--run', 'sim')).added_unclaimed.lanes, ['b'])
  const watched = await lw('watch', '--run', 'sim', '--wait', '0')
  assert.equal(watched.ended, false)
  assert.ok(watched.changes.some((c: any) => c.event === 'added_unclaimed'))

  const copy = join(tmp, 'lanes.js')
  const written = await lw('engine', '--run', 'sim', '--epoch', '2', '--workers', 'w1', '--out', copy)
  assert.deepEqual(written.invocations.map((i: any) => i.args.role), ['merger', 'worker'])
  const baked = readFileSync(copy, 'utf8').split('\n').find((l) => l.startsWith('const LW_BAKED = '))!
  assert.deepEqual(new Function(`${baked}\nreturn LW_BAKED`)().plan, JSON.parse(readFileSync(planFile, 'utf8')))
})
