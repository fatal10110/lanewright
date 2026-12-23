// Scenario 68 (run alone with node --import tsx --test sim/scenarios/68-engine-copy.test.ts): the
// engine copy `lw engine` writes runs a launch that passes neither plan nor profile (#169).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkEngine } from '../../scripts/check-engine.ts'
import { main } from '../../src/cli/main.ts'
import { BAKED_LINE } from '../../src/shared/baked.ts'
import { PROFILE, engine, lane, within, world } from '../harness.ts'

const CLI = fileURLToPath(new URL('../../cli/lw.mjs', import.meta.url))
const NASTY = 'say "quoted" \'single\' `back` ${HOME} </script> \\n \u2028 __proto__ $& $1'
const PLAN = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A', { tasks: [NASTY] })] }] }

function setup(t: TestContext, stored: unknown = PLAN) {
  const tmp = mkdtempSync(join(tmpdir(), 'lw-engine-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const state = join(tmp, 'state')
  mkdirSync(join(state, 'sim'), { recursive: true })
  writeFileSync(join(state, 'profile.json'), JSON.stringify(PROFILE))
  const planFile = join(state, 'sim', 'plan.json')
  writeFileSync(planFile, JSON.stringify(stored, null, 2))
  const lw = async (...argv: string[]) => lwAt(CLI, ...argv)
  const lwAt = async (cliPath: string, ...argv: string[]) => {
    let stdout = '', stderr = ''
    const code = await main(['--state', state, ...argv], { io: { stdout: s => { stdout += s }, stderr: s => { stderr += s } }, env: {}, cwd: tmp, cliPath })
    return { code, stderr, json: stdout ? JSON.parse(stdout) : undefined }
  }
  return { tmp, state, planFile, lw, lwAt, file: join(tmp, 'lanes.js') }
}

// One launch: the prompts its agents got and what it logged.
async function launch(args: any, file?: string) {
  const w = world(2, {})
  const prompts: string[] = []
  const logs: string[] = []
  const agent: typeof w.agent = (prompt, opts) => { prompts.push(prompt); return w.agent(prompt, opts) }
  const fn = engine(file ? { file } : { built: true })
  const res = await within(fn(args, agent, w.parallel, (m: string) => { logs.push(m) }, () => {}), () => 'hang: ' + w.labels.slice(-6).join(' > '))
  assert.deepEqual(w.unframed, [])
  return { res, prompts: prompts.sort(), logs }
}

const ARGS = { run: 'sim', role: 'track', track: 'A', epoch: '1' }

test('68. the written copy gives the same prompts with no plan or profile arg; launch args win', async (t) => {
  const c = setup(t)
  const r = await c.lw('engine', '--run', 'sim', '--out', c.file)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.epoch, '1')
  assert.deepEqual(r.json.invocations.map((i: any) => [i.scriptPath, i.role, i.args.role, i.args.probe, 'plan' in i.args]),
    [[c.file, 'merger', 'merger', true, false], [c.file, 'track', 'track', false, false]])

  const source = readFileSync(c.file, 'utf8')
  assert.deepEqual(checkEngine(source, 'copy.js'), [])
  const baked = new Function(source.split('\n').find(l => l.startsWith('const LW_BAKED = '))! + '\nreturn LW_BAKED')()
  assert.deepEqual(baked.plan, PLAN)
  assert.deepEqual(baked.profile, PROFILE)

  const passed = await launch({ ...ARGS, plan: PLAN, profile: PROFILE })
  const copy = await launch(ARGS, c.file)
  assert.ok(passed.prompts.some(p => p.includes(NASTY)), 'the task text reaches a prompt')
  assert.deepEqual(copy.prompts, passed.prompts)
  assert.deepEqual(copy.res, passed.res)
  const version = JSON.parse(readFileSync(new URL('../../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version
  assert.ok(copy.logs.includes(`engine copy: lanewright ${version}, run sim, plan ${r.json.plan_hash}`), copy.logs.join('\n'))

  const other = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('z', 'A')] }] }
  const won = await launch({ ...ARGS, plan: other, profile: { ...PROFILE, repo: 'acme/other' } }, c.file)
  assert.ok(won.prompts.some(p => p.includes('acme/other')) && !won.prompts.some(p => p.includes(NASTY)))
  assert.ok(won.logs.some(m => m.includes("the launch args' plan and profile win")))

  await assert.rejects(launch({ ...ARGS, run: 'else' }, c.file), /holds the plan of run sim, not of else/)
})

test('68. a graph plan needs --workers on a first launch; an invalid plan writes nothing', async (t) => {
  const c = setup(t, { lanes: [{ slug: 'a', issues: [1] }] })
  const none = await c.lw('engine', '--run', 'sim', '--out', c.file)
  assert.equal(none.code, 1)
  assert.match(none.stderr, /pass --workers/)
  const r = await c.lw('engine', '--run', 'sim', '--out', c.file, '--workers', 'w1,w2')
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(r.json.invocations.map((i: any) => [i.args.role, i.args.worker]), [['merger', undefined], ['worker', 'w1'], ['worker', 'w2']])

  const bad = setup(t, { lanes: [{ slug: 'Bad Slug', issues: [1] }] })
  const refused = await bad.lw('engine', '--run', 'sim', '--out', bad.file, '--workers', 'w1')
  assert.equal(refused.code, 1)
  assert.equal(refused.json.ok, false)
  assert.ok(refused.json.errors.length)
  assert.throws(() => readFileSync(bad.file), /ENOENT/)
})

test('68. lw status reports a copy that no longer matches the stored plan', async (t) => {
  const c = setup(t)
  const written = (await c.lw('engine', '--run', 'sim', '--out', c.file)).json
  assert.equal((await c.lw('status', '--run', 'sim')).json.stale_engine, undefined)
  writeFileSync(c.planFile, JSON.stringify(PLAN)) // the same plan in another layout
  assert.equal((await c.lw('status', '--run', 'sim')).json.stale_engine, undefined)
  writeFileSync(c.planFile, JSON.stringify({ ...PLAN, base: 'next' }))
  const stale = (await c.lw('status', '--run', 'sim')).json.stale_engine
  assert.equal(stale.file, c.file)
  assert.equal(stale.plan_hash, written.plan_hash)
  assert.notEqual(stale.stored_plan_hash, written.plan_hash)
  rmSync(c.file)
  assert.equal((await c.lw('status', '--run', 'sim')).json.stale_engine, undefined)
})

test('68. lw engine refuses a missing profile, a wrong placeholder count and --out on the plugin engine', async (t) => {
  const c = setup(t)
  // A plugin directory of its own, so the engine under test is never the repository's.
  const source = join(c.tmp, 'plugin', 'engine', 'lanes.js')
  mkdirSync(join(c.tmp, 'plugin', 'engine'), { recursive: true })
  const refused = async (lines: string[], out: string, error: RegExp) => {
    writeFileSync(source, lines.join('\n'))
    const r = await c.lwAt(join(c.tmp, 'plugin', 'cli', 'lw.mjs'), 'engine', '--run', 'sim', '--out', out)
    assert.equal(r.code, 1)
    assert.match(r.stderr, error)
    assert.equal(readFileSync(source, 'utf8'), lines.join('\n'))
    assert.throws(() => readFileSync(c.file), /ENOENT/)
  }
  await refused(['return 1'], c.file, /exactly one placeholder line/)
  await refused([BAKED_LINE, BAKED_LINE], c.file, /exactly one placeholder line/)
  await refused([BAKED_LINE], source, /plugin's own engine/)
  rmSync(join(c.state, 'profile.json'))
  await refused([BAKED_LINE], c.file, /no resolved profile/)
})
