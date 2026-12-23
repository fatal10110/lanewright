import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import { resolveProfile } from '../../src/cli/profile.ts'

class RecoverCase extends Case {
  readonly state: string
  constructor(t: TestContext, profile: Record<string, unknown> = {}) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(this.state)
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/w', root: '/nonexistent', base: 'main', integrate: 'local', worktrees: join(this.tmp, 'wt'), ...profile })
    Object.assign(this.env, { LW_STATE: this.state })
  }
  run(plan: unknown, name = 'r'): string {
    const rd = join(this.state, name)
    mkdirSync(rd)
    writeJson(join(rd, 'plan.json'), plan)
    return rd
  }
  lane(rd: string, slug: string, st: unknown): void {
    mkdirSync(join(rd, 'lanes', slug), { recursive: true })
    writeJson(join(rd, 'lanes', slug, 'state.json'), st)
  }
}

const GRAPH = { integrate: 'local', lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2] }] }

test('graph run: next epoch, workers from claims, stop cleared, merger first', (t) => {
  const c = new RecoverCase(t, { recoverCommands: ['docker start db'] })
  const rd = c.run(GRAPH)
  c.lane(rd, 'a', { status: 'stopped', claim: { worker: 'w2', epoch: '3' } })
  c.lane(rd, 'b', { status: 'stopped', claim: { worker: 'w1', epoch: '2' } })
  writeFileSync(join(rd, 'STOP'), '')
  writeFileSync(join(rd, 'DRAIN'), '')
  const r = c.cli(['recover', '--run', 'r'])
  assert.equal(r.epoch, '4')
  assert.deepEqual(r.cleared, ['STOP', 'DRAIN'])
  assert.deepEqual(r.commands, ['docker start db'])
  assert.ok(!existsSync(join(rd, 'STOP')))
  assert.deepEqual(r.invocations.map((i: any) => [i.role, i.probe, i.args.worker]), [['merger', true, undefined], ['worker', false, 'w1'], ['worker', false, 'w2']])
  assert.deepEqual(r.invocations[0].args, { run: 'r', epoch: '4', role: 'merger', probe: true, workers: ['w1', 'w2'] })
  assert.deepEqual(r.invocations.map((i: any) => i.args.probe), [true, false, false])
  assert.equal(r.plan_file, join(rd, 'plan.json'))
  assert.match(r.note, /`lw engine --run r --epoch 4 --workers w1,w2 --out <file>`/)
})

test('a fresh alive marker refuses, --force goes on, an old one does not count', (t) => {
  const c = new RecoverCase(t)
  const rd = c.run(GRAPH)
  const marker = join(rd, 'broker-merge.alive')
  writeFileSync(marker, '')
  writeFileSync(join(rd, 'STOP'), '')
  const bad = c.raw(['recover', '--run', 'r', '--workers', 'w1'])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /merge broker/)
  assert.ok(existsSync(join(rd, 'STOP')), 'a refusal changes nothing')
  const forced = c.cli(['recover', '--run', 'r', '--workers', 'w1', '--force'])
  assert.deepEqual(forced.alive, { merge: true, helper: false })
  const old = new Date(Date.now() - 2 * 3600 * 1000)
  utimesSync(marker, old, old)
  assert.deepEqual(c.cli(['recover', '--run', 'r', '--workers', 'w1', '--epoch', '9']).alive, { merge: false, helper: false })
})

test('graph run with no claims needs --workers', (t) => {
  const c = new RecoverCase(t)
  c.run(GRAPH)
  const r = c.raw(['recover', '--run', 'r'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--workers/)
  assert.equal(c.cli(['recover', '--run', 'r', '--workers', 'a,b']).invocations.length, 3)
})

test('waves run: tracks, epoch from the track directories', (t) => {
  const c = new RecoverCase(t)
  const rd = c.run({ integrate: 'local', tracks: ['A', 'B'], waves: [{ lanes: [{ slug: 'a', track: 'A', issues: [1] }] }] })
  mkdirSync(join(rd, 'tracks', '5'), { recursive: true })
  const r = c.cli(['recover', '--run', 'r'])
  assert.equal(r.epoch, '6')
  assert.deepEqual(r.invocations.map((i: any) => i.args.track ?? i.role), ['merger', 'A', 'B'])
  assert.deepEqual(r.commands, [])
})

test('profile recoverCommands must be a list of non-empty strings', (t) => {
  const c = new RecoverCase(t)
  const errs = (rc: unknown): string[] => {
    const proj = join(c.tmp, `p${JSON.stringify(rc).length}${Math.abs(String(JSON.stringify(rc)).charCodeAt(2) || 0)}`)
    mkdirSync(join(proj, '.git'), { recursive: true })
    mkdirSync(join(proj, '.lanewright'), { recursive: true })
    writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify({ repo: 'acme/app', recoverCommands: rc }))
    return resolveProfile('.lanewright/profile.json', '/cli', proj)[1]
  }
  assert.deepEqual(errs(['docker start db', 'make up']), [])
  assert.deepEqual(errs('docker start db'), ['recoverCommands must be a list of non-empty shell command strings'])
  assert.deepEqual(errs(['']), ['recoverCommands must be a list of non-empty shell command strings'])
})

test('a fresh marker from another boot does not block; the current boot id does; no boot id keeps the age test', (t) => {
  const c = new RecoverCase(t)
  const rd = c.run(GRAPH)
  const marker = join(rd, 'broker-merge.alive')
  const bootFile = join(c.tmp, 'boot_id')
  Object.assign(c.env, { LW_BOOT_ID_FILE: bootFile })
  writeFileSync(bootFile, 'boot-now\n')
  writeFileSync(marker, 'boot-before\n')
  assert.deepEqual(c.cli(['recover', '--run', 'r', '--workers', 'w1']).alive, { merge: false, helper: false })
  writeFileSync(marker, 'boot-now\n')
  assert.equal(c.raw(['recover', '--run', 'r', '--workers', 'w1']).status, 1)
  writeFileSync(marker, 'boot-before\n')
  Object.assign(c.env, { LW_BOOT_ID_FILE: join(c.tmp, 'missing') })
  assert.equal(c.raw(['recover', '--run', 'r', '--workers', 'w1']).status, 1)
})
