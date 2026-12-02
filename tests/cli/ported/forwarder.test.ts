// Port of tests/test_forwarder.py: cli/lw.py is a forwarder to the Node CLI (cli/lw.mjs): same
// output, exit code and working directory, through a symlink too, and a plain stderr message (no
// traceback) when node is missing. It runs cli/lw.py directly, whatever LW_CLI names.
// Same scenarios, assertions and skips (plus: python3 must be on PATH to run the forwarder).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, ROOT, which } from './helpers.ts'
import type { Run } from './helpers.ts'

const FORWARDER = join(ROOT, 'cli', 'lw.py')
const LW_MJS = join(ROOT, 'cli', 'lw.mjs')
const PYTHON = which('python3')
const noPython = PYTHON && existsSync(FORWARDER) ? false : 'needs python3 and cli/lw.py'
const skip = noPython || (which('node') && existsSync(LW_MJS) ? false : 'needs node and cli/lw.mjs')

// stdin comes from a file when given: Node's own stdio pipes are sockets, which /dev/stdin cannot
// open, while Python's subprocess hands the child a real pipe.
function exec(cmd: string, args: string[], opts: { cwd?: string, stdin?: string, env?: NodeJS.ProcessEnv } = {}): Run {
  const fd = opts.stdin ? openSync(opts.stdin, 'r') : 'ignore'
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], cwd: opts.cwd, env: opts.env })
    if (r.error) throw r.error
    return { status: r.status, stdout: r.stdout, stderr: r.stderr }
  } finally {
    if (typeof fd === 'number') closeSync(fd)
  }
}

function both(c: Case, args: string[], input?: string): [Run, Run] {
  let stdin: string | undefined
  if (input !== undefined) {
    stdin = join(c.tmp, 'stdin')
    writeFileSync(stdin, input)
  }
  const py = exec(PYTHON!, [FORWARDER, ...args], { cwd: c.tmp, stdin })
  const node = exec('node', [LW_MJS, ...args], { cwd: c.tmp, stdin })
  return [py, node]
}

test('same output and exit code as the node cli', { skip }, (t: TestContext) => {
  const c = new Case(t)
  // A relative --state resolves against the caller's working directory, as with Node.
  let [py, node] = both(c, ['--state', 'st', 'status', '--run', 'x'])
  assert.deepEqual([py.status, py.stdout], [node.status, node.stdout])
  JSON.parse(py.stdout)
  ;[py, node] = both(c, ['--state', 'st', 'no-such-command'])
  assert.notEqual(node.status, 0)
  assert.deepEqual([py.status, py.stdout, py.stderr], [node.status, node.stdout, node.stderr])
})

test('stdin reaches the node cli', { skip }, (t: TestContext) => {
  const c = new Case(t)
  const plan = JSON.stringify({ lanes: [{ slug: 'a', issues: [1] }] })
  const [py, node] = both(c, ['validate', '/dev/stdin'], plan)
  assert.deepEqual([py.status, JSON.parse(py.stdout).ok], [0, true], py.stderr)
  assert.equal(py.stdout, node.stdout)
})

test('a symlink to the forwarder still finds lw.mjs', { skip }, (t: TestContext) => {
  const c = new Case(t)
  const link = join(c.tmp, 'lw.py')
  symlinkSync(FORWARDER, link)
  const r = exec(PYTHON!, [link, '--state', 'st', 'status', '--run', 'x'], { cwd: c.tmp })
  assert.equal(r.status, 0, r.stderr)
  JSON.parse(r.stdout)
})

test('missing node exits 1 with a message and no traceback', { skip: noPython }, (t: TestContext) => {
  const c = new Case(t)
  const r = exec(PYTHON!, [FORWARDER, 'status', '--run', 'x'], { env: { ...process.env, PATH: c.tmp } })
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
  assert.ok(r.stderr.includes('Node.js'), r.stderr)
  assert.ok(!r.stderr.includes('Traceback'), r.stderr)
})
