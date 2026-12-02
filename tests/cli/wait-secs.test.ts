// waitSecs: the profile field's validation and the run config it builds (src/engine/context.ts).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { resolveProfile } from '../../src/cli/profile.ts'
import { buildConfig } from '../../src/engine/context.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-wait-secs-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

function errors(name: string, prof: unknown): string[] {
  const proj = join(tmp, name)
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify(prof))
  return resolveProfile('.lanewright/profile.json', '/cli', proj)[1]
}

test('the profile waitSecs is a whole number of seconds from 1 to 570', () => {
  assert.deepEqual(errors('ok', { repo: 'acme/app', waitSecs: 270 }), [])
  assert.deepEqual(errors('max', { repo: 'acme/app', waitSecs: 570 }), [])
  const msg = "waitSecs must be a whole number of seconds from 1 to 570 (the CLI's longest wait)"
  for (const [i, v] of [0, 571, 1.5, '270'].entries()) assert.deepEqual(errors(`bad${i}`, { repo: 'acme/app', waitSecs: v }), [msg], String(v))
})

const PROFILE = { repo: 'acme/widgets', root: '/repo', worktrees: '/wt', state: '/wt/.lanewright', cli: '/plugin/cli/lw.mjs' }
const cfg = (args: any) => buildConfig({ run: 'r1', track: 't1', plan: { tracks: ['t1'], waves: [] }, ...args, profile: { ...PROFILE, ...(args.profile || {}) } }, () => {})

test('waitSecs defaults to 270 and the polling counts cover about 57 minutes, capped at 30', () => {
  const d = cfg({})
  assert.deepEqual([d.WAIT_SECS, d.WAIT_CALLS, d.TAKE_CALLS], [270, 12, 12])
  const old = cfg({ waitSecs: 570 })
  assert.deepEqual([old.WAIT_SECS, old.WAIT_CALLS, old.TAKE_CALLS], [570, 6, 6])
  assert.deepEqual([cfg({ waitSecs: 60 }).WAIT_CALLS, cfg({ waitSecs: 60 }).TAKE_CALLS], [30, 30], 'the cap under lw-coord\'s turn cap stays')
  assert.equal(cfg({ waitSecs: 270, waitCalls: 4, takeCalls: 50 }).WAIT_CALLS, 4, 'an explicit waitCalls wins')
  assert.equal(cfg({ waitSecs: 270, waitCalls: 4, takeCalls: 50 }).TAKE_CALLS, 30)
  assert.equal(cfg({ profile: { waitSecs: 200 } }).WAIT_SECS, 200)
  assert.equal(cfg({ waitSecs: 150, profile: { waitSecs: 200 } }).WAIT_SECS, 150, 'the arg wins')
  for (const v of [0, 571, 2.5, '200']) assert.equal(cfg({ waitSecs: v }).WAIT_SECS, 270, `${v} falls back`)
})
