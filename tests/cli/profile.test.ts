import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { resolveProfile } from '../../src/cli/profile.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-profile-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

function project(name: string, prof: unknown): string {
  const proj = join(tmp, name)
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright', 'prompts'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'prompts', 'checks.md'), '\nRun the tests.\n\n')
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify(prof))
  return proj
}

test('defaults, @file texts, project-relative paths and the cli path', () => {
  const proj = project('p1', { repo: 'acme/app', text: { checks: '@prompts/checks.md' }, paths: { ref: '../ref' }, skills: { dir: 'skills' } })
  const [prof, errs] = resolveProfile('.lanewright/profile.json', '/opt/lw/cli/lw.mjs', proj)
  assert.deepEqual(errs, [])
  assert.equal(prof.root, proj)
  assert.equal(prof.worktrees, `${proj}-worktrees`)
  assert.equal(prof.state, `${proj}-worktrees/.lanewright`)
  assert.deepEqual((prof.text as Record<string, unknown>).checks, 'Run the tests.')
  assert.equal((prof.paths as Record<string, unknown>).ref, join(tmp, 'ref'))
  assert.equal((prof.skills as Record<string, unknown>).dir, join(proj, 'skills'))
  assert.equal(prof.cli, '/opt/lw/cli/lw.mjs')
  assert.equal(prof.profileFile, join(proj, '.lanewright', 'profile.json'))
  assert.deepEqual(Object.keys(prof), ['repo', 'text', 'paths', 'skills', 'root', 'worktrees', 'state', 'base', 'branch',
    'requiredChecks', 'helpers', 'integrate', 'cli', 'profileFile'])
})

test('branchPattern is checked as a JavaScript RegExp at lw profile', () => {
  const ok = project('p2', { repo: 'acme/app', branchPattern: '(feature|fix)/\\d+-[a-z0-9-]+' })
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', ok)[1], [])
  for (const [pat, want] of [['wf/(?P<n>.+)', /^branchPattern: \(\?P\.\.\.\) is Python-only/], ['wf/.+\\Z', /^branchPattern: \\Z is Python-only/],
    ['(?i)wf/.+', /^branchPattern: inline flags/], ['wf/(', /^branchPattern: not a JavaScript regular expression/]] as const) {
    const proj = project(`bad-${pat.length}-${want.source.length}`, { repo: 'acme/app', branchPattern: pat })
    const errs = resolveProfile('.lanewright/profile.json', '/cli', proj)[1]
    assert.equal(errs.length, 1, pat)
    assert.match(errs[0]!, want)
  }
})

test('errors in Python order with Python reprs', () => {
  const proj = project('p3', { repo: 'nope', branch: 'wf/x', worktreeSetupWait: true, helpers: { merge: { describe: 'x' }, 'a b': 5 },
    gates: ['ci', { kind: 'local' }, 7] })
  const errs = resolveProfile('.lanewright/profile.json', '/cli', proj)[1]
  assert.deepEqual(errs, ['repo must be owner/name of the GitHub repository', 'branch must contain {slug}',
    "worktreeSetupWait must be a number of seconds from 1 to 540 (agents' Bash calls end at 600)",
    "bad helper name 'merge'", "bad helper name 'a b'", 'helper a b: needs a describe line',
    'gates must be a list of gate names or {kind, ...} objects'])
})

test('checkpointCalls and maxCheckpoints must be whole numbers in range', () => {
  const ok = project('ckpt-ok', { repo: 'acme/app', checkpointCalls: 25, maxCheckpoints: 0 })
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', ok)[1], [])
  const bad = project('ckpt-bad', { repo: 'acme/app', checkpointCalls: 0, maxCheckpoints: 1.5 })
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', bad)[1], [
    'checkpointCalls must be a whole number of at least 1', 'maxCheckpoints must be a whole number of at least 0'])
  const str = project('ckpt-str', { repo: 'acme/app', checkpointCalls: '25' })
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', str)[1], ['checkpointCalls must be a whole number of at least 1'])
})

test('readCap must be a whole number of at least 1', () => {
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project('cap-ok', { repo: 'acme/app', readCap: 120 }))[1], [])
  for (const [i, v] of [0, 1.5, '200'].entries()) {
    assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project(`cap-bad${i}`, { repo: 'acme/app', readCap: v }))[1], ['readCap must be a whole number of at least 1'])
  }
})

test('updateBranch is always (the default) or required', () => {
  const [def, errs] = resolveProfile('.lanewright/profile.json', '/cli', project('ub-def', { repo: 'acme/app' }))
  assert.deepEqual([errs, def.updateBranch], [[], undefined])
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project('ub-req', { repo: 'acme/app', updateBranch: 'required' }))[1], [])
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project('ub-bad', { repo: 'acme/app', updateBranch: 'never' }))[1], ['updateBranch must be one of always, required'])
})

test('efforts maps a role that has a default effort to an effort', () => {
  const ok = project('eff-ok', { repo: 'acme/app', efforts: { merge: 'medium', brief: 'low', scout: 'xhigh' } })
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', ok)[1], [])
  const msg = /^efforts maps a role \(coord, deliver, merge, brief, scout, runner\) to an effort \(low, medium, high, xhigh, max\)/
  for (const [name, efforts] of [['role', { nobody: 'low' }], ['impl', { impl: 'low' }], ['value', { merge: 'fast' }], ['type', ['low']], ['str', 'low']] as const) {
    const errs = resolveProfile('.lanewright/profile.json', '/cli', project('eff-' + name, { repo: 'acme/app', efforts }))[1]
    assert.equal(errs.length, 1, name)
    assert.match(errs[0]!, msg, name)
  }
})

test('earlyGates is a boolean and localGateSlots a whole number of at least 1', () => {
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project('eg-ok', { repo: 'acme/app', earlyGates: true, localGateSlots: 2 }))[1], [])
  assert.deepEqual(resolveProfile('.lanewright/profile.json', '/cli', project('eg-bad', { repo: 'acme/app', earlyGates: 'yes', localGateSlots: 0 }))[1], [
    'earlyGates must be true or false', 'localGateSlots must be a whole number of at least 1'])
})

test('metricsCommands: names to regular expressions', () => {
  const resolve = (name: string, metricsCommands: unknown) => resolveProfile('.lanewright/profile.json', '/opt/lw/cli/lw.mjs', project(name, { repo: 'acme/app', metricsCommands }))[1]
  assert.deepEqual(resolve('mc1', { heavy: 'run-heavy' }), [])
  for (const [name, bad] of Object.entries({ mc2: 'run-heavy', mc3: { heavy: '' }, mc4: { heavy: 3 }, mc5: { heavy: '(' } })) {
    const errs = resolve(name, bad)
    assert.equal(errs.length, 1)
    assert.match(errs[0]!, /metricsCommands/)
  }
})
