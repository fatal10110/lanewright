// Unit tests of the outside-world helpers (Phase 1c): shell quoting, process liveness, and the
// GraphQL-refusal decision on gh's whole message.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { GhError, dig, graphqlRefused } from '../../src/cli/github.ts'
import { awaitExit, getpgid, pidAlive, procStarted, shellQuote, spawnDetached } from '../../src/cli/proc.ts'

test('shellQuote matches shlex.quote', () => {
  const cases = ['', 'abc', 'a b', "it's", 'x;rm -rf /', '/p/a-b_c.json', 'é', '$HOME']
  const py = spawnSync('python3', ['-c', 'import shlex,sys,json; print(json.dumps([shlex.quote(s) for s in json.loads(sys.argv[1])]))', JSON.stringify(cases)], { encoding: 'utf8' })
  if (py.status !== 0) return // no python3: nothing to compare against
  assert.deepEqual(cases.map(shellQuote), JSON.parse(py.stdout))
  for (const s of cases) assert.equal(spawnSync('bash', ['-c', `printf %s ${shellQuote(s)}`], { encoding: 'utf8' }).stdout, s)
})

test('a long GraphQL refusal is decided on the whole message; only the printed text is cut', () => {
  const full = `HTTP 403: GitHub GraphQL is not available. ${'more detail. '.repeat(40)}`
  const e = new GhError(full)
  assert.equal(e.message, full.slice(-300))
  assert.ok(!e.message.toLowerCase().includes('graphql'))
  assert.ok(graphqlRefused(e))
  assert.ok(!graphqlRefused(new GhError('HTTP 404: Not Found')))
  assert.ok(!graphqlRefused(new Error('graphql')), 'only a gh failure is a refusal')
})

test('dig names a missing key like a KeyError', () => {
  assert.equal(dig({ a: { b: 1 } }, 'a', 'b'), 1)
  assert.throws(() => dig({ a: {} }, 'a', 'b'), { name: 'DataError', message: "'b'" })
})

test('a detached child leads its own session; liveness checks the start time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-proc-'))
  try {
    const child = spawnDetached('echo hi; sleep 30', { cwd: dir, logFile: join(dir, 'log') })
    assert.equal(getpgid(child.pid), child.pid)
    const started = procStarted(child.pid)
    assert.ok(started)
    assert.ok(pidAlive(child.pid, started))
    assert.ok(!pidAlive(child.pid, `${started}0`), 'another start time: a reused pid')
    for (let i = 0; i < 100 && readFileSync(join(dir, 'log'), 'utf8') === ''; i++) await sleep(50)
    process.kill(-child.pid, 'SIGKILL')
    await awaitExit(child, 5000)
    assert.ok(child.done())
    assert.ok(!pidAlive(child.pid, started))
    assert.equal(readFileSync(join(dir, 'log'), 'utf8'), 'hi\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
