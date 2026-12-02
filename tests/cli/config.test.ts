import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Config, branchPatternError, ciPollSecs, ghCommand, pollSecs, setupTimeoutSecs, stateFromEnv } from '../../src/cli/config.ts'
import { CliError } from '../../src/cli/errors.ts'

const tmp = mkdtempSync(join(tmpdir(), 'lw-config-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

function stateWith(name: string, prof: unknown): string {
  const d = join(tmp, name)
  mkdirSync(d, { recursive: true })
  if (prof !== undefined) writeFileSync(join(d, 'profile.json'), JSON.stringify(prof))
  return d
}

test('a state dir without profile.json is not an error; need_repo then is', () => {
  const d = stateWith('empty', undefined)
  symlinkSync(d, join(tmp, 'empty-link'))
  const c = Config.load(join(tmp, 'empty-link'))
  assert.equal(c.state, join(realpathSync(tmp), 'empty'))
  assert.equal(c.repo, null)
  assert.throws(() => c.needRepo(), (e: unknown) => e instanceof CliError
    && e.message === `no profile.json in ${c.state}: run \`lw profile --write\` first`)
})

test('the profile fields and their defaults', () => {
  const c = Config.load(stateWith('full', {
    root: '/src/app', repo: 'acme/app', branchPattern: '(feature|fix)/\\d+-[a-z0-9-]+', requiredChecks: ['test'],
    helpers: { scout: {}, lookup: {}, Zed: {} }, worktreeSetup: 'make deps', worktreeSetupWait: 90, integrate: 'local', gates: ['ci'],
  }))
  assert.equal(c.needRepo(), '/src/app')
  assert.equal(c.worktrees, '/src/app-worktrees')
  assert.deepEqual([c.ghRepo, c.base, c.branch, c.integrate], ['acme/app', 'main', 'wf/{slug}', 'local'])
  assert.deepEqual(c.helperTypes, ['Zed', 'lookup', 'scout'])
  assert.deepEqual(c.gatesRaw, ['ci'])
  assert.equal(c.worktreeSetupWait, 90)
  assert.ok(c.branchPattern!.test('fix/12-x'))
  assert.ok(!c.branchPattern!.test('xfix/12-x'), 'the pattern matches the whole branch')
  const d = Config.load(stateWith('defaults', { root: '/r' }))
  assert.deepEqual([d.gatesRaw, d.branchPattern, d.integrate, d.worktreeSetupWait], [null, null, 'squash', 0])
})

test('worktreeSetupWait counts only when it is a positive number, not a boolean', () => {
  for (const [w, want] of [[true, 0], [0, 0], [-5, 0], ['90', 0], [12.5, 12.5]] as const) {
    assert.equal(Config.load(stateWith(`wait-${String(w)}`, { root: '/r', worktreeSetupWait: w })).worktreeSetupWait, want, String(w))
  }
})

test('branchPattern is a JavaScript RegExp: Python-only syntax is refused by name', () => {
  assert.equal(branchPatternError('(feature|fix)/\\d+-[a-z0-9-]+'), null)
  assert.equal(branchPatternError('wf/(?<n>[a-z]+)'), null)
  assert.equal(branchPatternError('a[(?P]b'), null, 'inside a class it is text')
  assert.equal(branchPatternError('a\\\\Z'), null, 'an escaped backslash then Z')
  assert.match(branchPatternError('wf/(?P<n>[a-z]+)')!, /\(\?P\.\.\.\) is Python-only/)
  assert.match(branchPatternError('wf/.+\\Z')!, /\\Z is Python-only/)
  assert.match(branchPatternError('\\Awf/.+')!, /\\A is Python-only/)
  assert.match(branchPatternError('(?i)wf/.+')!, /inline flags/)
  assert.match(branchPatternError('(?i:wf)/.+')!, /inline flags/)
  assert.match(branchPatternError('wf/x{,3}')!, /\{,n\} is Python-only/)
  assert.match(branchPatternError('wf/(')!, /not a JavaScript regular expression/)
  assert.match(branchPatternError(5)!, /must be a string/)
  assert.throws(() => Config.load(stateWith('badpat', { root: '/r', branchPattern: 'x\\Z' })),
    (e: unknown) => e instanceof CliError && /branchPattern 'x\\\\Z' in .*profile\.json: \\Z is Python-only/.test(e.message))
})

test('environment variables', () => {
  assert.equal(pollSecs({}), 3)
  assert.equal(pollSecs({ LW_POLL: '0.05' }), 0.05)
  assert.throws(() => pollSecs({ LW_POLL: 'fast' }), /LW_POLL must be a number of seconds, got 'fast'/)
  assert.equal(ciPollSecs({}), 30)
  assert.equal(ciPollSecs({ LW_CI_POLL: '0.1' }), 0.1)
  const c = new Config()
  assert.equal(setupTimeoutSecs(c, {}), 480)
  c.worktreeSetupWait = 60
  assert.equal(setupTimeoutSecs(c, {}), 60)
  assert.equal(setupTimeoutSecs(c, { LW_SETUP_TIMEOUT: '10' }), 10)
  assert.equal(setupTimeoutSecs(c, { LW_SETUP_TIMEOUT: '' }), 60)
  assert.equal(ghCommand({}), 'gh')
  assert.equal(ghCommand({ LW_GH: '/tmp/fake-gh' }), '/tmp/fake-gh')
  assert.equal(stateFromEnv({ LW_STATE: '/s' }), '/s')
  assert.equal(stateFromEnv({ LW_STATE: '' }), null)
  assert.equal(stateFromEnv({}), null)
})
