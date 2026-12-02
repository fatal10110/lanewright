import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COMMANDS, parseCli, usage } from '../../src/cli/args.ts'
import type { Args } from '../../src/cli/args.ts'
import { UsageError } from '../../src/cli/errors.ts'

const parse = (argv: string[], envState: string | null = null): Args => {
  const r = parseCli(argv, COMMANDS, envState)
  if ('help' in r) throw new Error('unexpected help')
  return r.args
}
const usageError = (argv: string[], msg: RegExp) =>
  assert.throws(() => parseCli(argv, COMMANDS, null), (e: unknown) => e instanceof UsageError && msg.test(e.message), argv.join(' '))

test('--set takes several values and repeats (argparse extend, nargs=+)', () => {
  const a = parse(['send', '--run', 'r', '--lane', 'a', '--box', 'review', '--kind', 'ready', '--set', 'stage=review', 'pr=7',
    '--set', 'head=abc', '--once'])
  assert.deepEqual(a.set, ['stage=review', 'pr=7', 'head=abc'])
  assert.equal(a.once, true)
  assert.equal(a.data, null)
  // --set=value takes exactly that one value.
  usageError(['state', '--run', 'r', '--lane', 'a', '--set=x=1', 'y=2'], /^unrecognized arguments: y=2$/)
  usageError(['state', '--run', 'r', '--lane', 'a', '--set'], /--set: expected at least one argument/)
})

test('--opt=value, and values that are a lone dash', () => {
  const a = parse(['send', '--run=r', '--lane=a', '--box', 'b', '--kind=k', '--data', '-'])
  assert.deepEqual([a.run, a.lane, a.kind, a.data], ['r', 'a', 'k', '-'])
  usageError(['send', '--run', '--lane', 'a'], /argument --run: expected one argument/)
})

test('positionals mixed in with options', () => {
  const a = parse(['lock', '--run', 'r', '--owner', 'o', 'acquire', '--wait', '0'])
  assert.deepEqual([a.action, a.owner, a.wait, a.name, a.stale_min, a.force], ['acquire', 'o', 0, 'merge', 180, false])
  assert.deepEqual(parse(['stopcheck', 'a', '--', '-b']).paths, ['a', '-b'])
  assert.deepEqual(parse(['stopcheck']).paths, [])
})

test('the global --state comes before the command; LW_STATE is its default', () => {
  assert.equal(parse(['--state', '/s', 'status', '--run', 'r']).state, '/s')
  assert.equal(parse(['--state=/s', 'status', '--run', 'r'], '/env').state, '/s')
  assert.equal(parse(['status', '--run', 'r'], '/env').state, '/env')
  assert.equal(parse(['validate', 'p.json'], '').state, null)
  usageError(['status', '--run', 'r', '--state', '/s'], /unrecognized arguments: --state \/s/)
})

test('types, choices, required arguments and flags', () => {
  const a = parse(['pause', '--secs', '1.5', '--broker', 'merge'])
  assert.deepEqual([a.secs, a.broker, a.run], [1.5, 'merge', null])
  assert.equal(parse(['pr-state', '--pr', '12']).pr, 12)
  assert.equal(parse(['recv', '--run', 'r', '--lane', 'a', '--box', 'b']).wait, 0)
  assert.equal(parse(['ask', '--run', 'r', '--from', 'a/impl', '--type', 't', '--question', 'q']).sender, 'a/impl')
  usageError(['pause', '--secs', '1', '--broker', 'x'], /argument --broker: invalid choice: 'x' \(choose from 'helper', 'merge'\)/)
  usageError(['pr-state', '--pr', 'x'], /argument --pr: invalid int value: 'x'/)
  usageError(['pause', '--secs', '8m'], /argument --secs: invalid float value: '8m'/)
  usageError(['send', '--run', 'r'], /the following arguments are required: --lane, --box, --kind/)
  usageError(['lock', '--run', 'r', '--owner', 'o', 'grab'], /argument action: invalid choice: 'grab'/)
  usageError(['validate'], /the following arguments are required: plan/)
  usageError(['profile', '--write=yes'], /argument --write: ignored explicit argument 'yes'/)
})

test('abbreviated options are not accepted', () => {
  usageError(['send', '--run', 'r', '--la', 'a', '--box', 'b', '--kind', 'k'], /required: --lane|unrecognized arguments: --la/)
  usageError(['profile', '--wri'], /unrecognized arguments: --wri/)
})

test('unknown commands and a missing command are usage errors', () => {
  usageError([], /the following arguments are required: cmd/)
  usageError(['nope'], /argument cmd: invalid choice: 'nope'/)
  usageError(['-x', 'status'], /unrecognized arguments: -x/)
})

test('-h and --help return the help text', () => {
  for (const argv of [['-h'], ['--help'], ['validate', '-h'], ['send', '--run', 'r', '--help']]) {
    const r = parseCli(argv, COMMANDS, null)
    assert.ok('help' in r && r.help.startsWith('usage: lw'), argv.join(' '))
  }
})

test('usage lists the positionals after the options, as argparse does', () => {
  const spec = (name: string) => COMMANDS.find((c) => c.name === name)!
  // python3 cli/lw.py lock -h, with the line wrapping joined
  assert.equal(usage(spec('lock')), 'usage: lw lock [-h] --run RUN [--name NAME] --owner OWNER [--wait WAIT] [--stale-min STALE_MIN] [--force] {acquire,release}')
  assert.equal(usage(spec('validate')), 'usage: lw validate [-h] plan')
})
