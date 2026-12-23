import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../../src/cli/config.ts'
import { findCycle, graphLevels, laneErrors, touchOverlap, validate } from '../../src/cli/plan.ts'

const lane = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, issues: [1], ...extra })
const noState = new Config()
const withState = Object.assign(new Config(), { state: '/state' })

test('booleans count as issue numbers, as in Python', () => {
  assert.deepEqual(laneErrors(lane('a', { issues: [true] }), 'squash', new Set(), noState), ['a', []])
  assert.deepEqual(laneErrors(lane('a', { issues: [false] }), 'squash', new Set(), noState)[1], ['a: issues must be a list of issue numbers'])
  assert.deepEqual(laneErrors(lane('a', { issues: [0] }), 'squash', new Set(), noState)[1], ['a: issues must be a list of issue numbers'])
  assert.deepEqual(laneErrors(lane('a', { issues: [], tasks: [] }), 'squash', new Set(), noState)[1], ['a: no issues and no tasks'])
})

test('numeric-looking slugs keep plan order (Map, not object keys)', () => {
  const lanes = [lane('b'), lane('101'), lane('a', { deps: ['b', '101'] }), lane('7', { deps: ['a'] })]
  assert.deepEqual(graphLevels(lanes), [['b', '101'], ['a'], ['7']])
  assert.deepEqual(findCycle(new Map([['b', ['101']], ['101', ['b']]])), ['b', '101', 'b'])
  const errs = validate({ lanes: [lane('b', { deps: ['101'] }), lane('101', { deps: ['b'] })] }, noState)
  assert.deepEqual(errs, ['dependency cycle: b -> 101 -> b'])
})

test('unknown lane gates are checked only with a state dir (Config.state truthiness)', () => {
  const plan = { lanes: [lane('a', { gates: ['verify'] })] }
  assert.deepEqual(validate(plan, noState), [])
  assert.deepEqual(validate(plan, withState), ["a: unknown gate 'verify'"])
  const gated = Object.assign(new Config(), { state: '/state', gatesRaw: [{ kind: 'local', name: 'verify', run: 'make' }] })
  assert.deepEqual(validate(plan, gated), [])
})

test('the profile branchPattern applies to every lane branch', () => {
  const cfg = Config.load.call(Config, '/nonexistent-state-dir')
  cfg.branch = 'feature/{slug}'
  cfg.branchPatternSource = '(feature|fix)/\\d+-[a-z0-9-]+'
  cfg.branchPattern = new RegExp(`^(?:${cfg.branchPatternSource})$`)
  const errs = validate({ lanes: [lane('12-ok'), lane('nope')] }, cfg)
  assert.deepEqual(errs, ["nope: branch 'feature/nope' does not match the profile's branchPattern '(feature|fix)/\\\\d+-[a-z0-9-]+'"])
})

test('malformed plans give errors, not crashes', () => {
  for (const plan of [[], 5, { lanes: 5 }, { waves: 5, tracks: ['A'] }, { tracks: ['A'], waves: ['x', { lanes: ['oops', 7] }] }]) {
    assert.ok(validate(plan, noState).length, JSON.stringify(plan))
  }
  assert.deepEqual(validate({ tracks: ['A'], waves: [{ lanes: ['oops'] }] }, noState), ["wave 0: a lane must be an object, not 'oops'"])
})

test('touch paths compare in one spelling', () => {
  assert.equal(touchOverlap(['./src/net/'], ['src//net/x.go']), 'src/net ~ src/net/x.go')
  assert.equal(touchOverlap(['src/a'], ['src/ab']), null)
  assert.equal(touchOverlap(['.'], ['docs']), '/ ~ docs')
})

test('a lane field brief must be a boolean', () => {
  for (const brief of [true, false]) assert.deepEqual(validate({ lanes: [lane('a', { brief })] }, noState), [])
  for (const brief of ['no', 0, null]) assert.deepEqual(validate({ lanes: [lane('a', { brief })] }, noState), ['a: brief must be true or false'])
})
