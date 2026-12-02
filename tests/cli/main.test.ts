import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { main } from '../../src/cli/main.ts'
import type { Handler } from '../../src/cli/main.ts'
import { out } from '../../src/cli/io.ts'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-main-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

async function run(argv: string[], env: Record<string, string> = {}, handlers?: Record<string, Handler>) {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    io: { stdout: (t) => { stdout += t }, stderr: (t) => { stderr += t } },
    env, cwd: tmp, cliPath: '/x/cli/lw.mjs', ...(handlers ? { handlers } : {}),
  })
  return { code, stdout, stderr }
}

const planFile = (plan: unknown) => {
  const p = join(tmp, `plan-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(p, JSON.stringify(plan))
  return p
}

test('success: one JSON object on stdout, exit 0', async () => {
  const r = await run(['validate', planFile({ lanes: [{ slug: 'a', issues: [1] }] })])
  assert.deepEqual(r, { code: 0, stdout: '{"ok": true, "errors": []}\n', stderr: '' })
})

test('a failed check: the JSON result on stdout and exit 1', async () => {
  const r = await run(['graph', planFile({ lanes: [] })])
  assert.equal(r.code, 1)
  assert.deepEqual(JSON.parse(r.stdout), { ok: false, errors: ['plan.lanes is empty'] })
})

test('errors: plain text on stderr, exit 1', async () => {
  const r = await run(['status', '--run', 'r'])
  assert.deepEqual([r.code, r.stdout], [1, ''])
  assert.equal(r.stderr, '--state (or LW_STATE) is required: the state dir that `lw profile --write` printed\n')
  const missing = await run(['validate', join(tmp, 'missing.json')])
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /cannot read the plan/)
  const later = await run(['ensure-base', '--run', 'r'], { LW_STATE: tmp }, {})
  assert.deepEqual([later.code, later.stderr], [1, 'lw ensure-base: not available in this version of the Node CLI yet\n'])
})

test('usage errors: exit 2', async () => {
  const r = await run(['validate'])
  assert.equal(r.code, 2)
  assert.equal(r.stderr, 'usage: lw validate [-h] plan\nlw validate: error: the following arguments are required: plan\n')
  assert.equal((await run(['bogus'])).code, 2)
  assert.equal((await run(['pause', '--secs', 'x'])).code, 2)
  const h = await run(['graph', '-h'])
  assert.deepEqual([h.code, h.stderr], [0, ''])
  assert.match(h.stdout, /^usage: lw graph \[-h\] plan/)
})

test('an unexpected exception is exit 1 with a message, not a crash', async () => {
  const r = await run(['validate', 'p'], {}, { validate: async () => { throw new TypeError('boom') } })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^lw: internal error: TypeError: boom/)
})

test('stopcheck: a banner and exit 3 inside a stopping lane worktree, else nothing and exit 0', async () => {
  const state = join(tmp, 'state')
  const wt = join(tmp, 'wt', 'wf-a')
  mkdirSync(join(wt, 'src'), { recursive: true })
  mkdirSync(join(state, 'r1', 'lanes', 'a'), { recursive: true })
  writeFileSync(join(state, 'r1', 'lanes', 'a', 'state.json'), JSON.stringify({ worktree: wt }))
  const env = { LW_STATE: state }
  assert.deepEqual(await run(['stopcheck', join(wt, 'src')], env), { code: 0, stdout: '', stderr: '' })
  writeFileSync(join(state, 'r1', 'STOP'), '')
  const banner = '### STOP: run r1 is stopping. Update your worklog, push nothing more, and return status stopped.\n'
  assert.deepEqual(await run(['stopcheck', join(wt, 'src', 'x.go')], env), { code: 3, stdout: banner, stderr: '' })
  assert.equal((await run(['stopcheck', join(tmp, 'wt', 'review-a')], env)).code, 3, 'the review worktree too')
  assert.equal((await run(['stopcheck', join(tmp, 'wt', 'wf-ab')], env)).code, 0, 'a sibling directory is not inside')
  assert.equal((await run(['stopcheck'], env)).code, 0, 'default: the cwd')
})

test('out() adds "stop": true while the run of the command is stopping', async () => {
  const state = join(tmp, 'stopstate')
  mkdirSync(join(state, 'r2'), { recursive: true })
  const echo: Handler = async (_a, ctx) => out(ctx, { ok: 1 })
  const handlers = { status: echo, pause: echo }
  assert.equal((await run(['status', '--run', 'r2'], { LW_STATE: state }, handlers)).stdout, '{"ok": 1}\n')
  writeFileSync(join(state, 'r2', 'STOP'), '')
  assert.equal((await run(['status', '--run', 'r2'], { LW_STATE: state }, handlers)).stdout, '{"ok": 1, "stop": true}\n')
  assert.equal((await run(['pause', '--secs', '0'], { LW_STATE: state }, handlers)).stdout, '{"ok": 1}\n', 'no --run: no flag')
})

test('lw profile --write stores the resolved profile; cli is the entry file', async () => {
  const proj = join(tmp, 'proj')
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'))
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify({ repo: 'acme/app', worktrees: '../wts' }))
  let stdout = ''
  const code = await main(['profile', '--write', '--quiet'], { io: { stdout: (t) => { stdout += t }, stderr: () => {} }, env: {}, cwd: proj, cliPath: '/x/cli/lw.mjs' })
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(stdout), { ok: true, state: join(tmp, 'wts', '.lanewright'), cli: '/x/cli/lw.mjs' })
  const saved = readFileSync(join(tmp, 'wts', '.lanewright', 'profile.json'), 'utf8')
  assert.ok(saved.startsWith('{\n "repo": "acme/app",\n'))
  assert.equal(JSON.parse(saved).root, proj)
})

test('the built CLI keeps the contract end to end, and records cli/lw.mjs as its cli', () => {
  const cli = join(ROOT, 'cli', 'lw.mjs')
  const proj = join(tmp, 'proj2')
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'))
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify({ repo: 'acme/app' }))
  const env = { ...process.env, LW_STATE: '' }
  const ok = spawnSync(process.execPath, [cli, 'profile', '--quiet'], { cwd: proj, env, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).cli, realpathSync(cli))
  const usage = spawnSync(process.execPath, [cli, 'validate'], { env, encoding: 'utf8' })
  assert.equal(usage.status, 2)
  const err = spawnSync(process.execPath, [cli, 'status', '--run', 'r'], { env, encoding: 'utf8' })
  assert.deepEqual([err.status, err.stdout], [1, ''])
  assert.match(err.stderr, /--state \(or LW_STATE\) is required/)
})

test('the CLI sources never call process.exit()', () => {
  const dir = join(ROOT, 'src', 'cli')
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const code = readFileSync(join(dir, f), 'utf8').replace(/\/\/.*$/gm, '')
    assert.ok(!/\bprocess\.exit\(/.test(code), f)
  }
})
