// The lock spike (#8): node:sqlite exclusive transactions as inter-process locks.
import './quiet-sqlite.ts'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const { acquire, withLock, waitBudget, LockError, LockTimeoutError, DEFAULT_WAIT_MS, MAX_WAIT_MS } = await import('../../src/cli/lock.ts')

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WORKER = fileURLToPath(new URL('./lock-worker.ts', import.meta.url))
let dir = ''
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'lw-lock-'))
})
after(() => rmSync(dir, { recursive: true, force: true }))

function worker(...args: string[]): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', WORKER, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Resolves with the child's stdout once it exits; rejects on a non-zero exit or any stderr. */
function finish(child: ChildProcess): Promise<string> {
  let out = ''
  let err = ''
  child.stdout!.on('data', (d) => (out += d))
  child.stderr!.on('data', (d) => (err += d))
  return new Promise((res, rej) =>
    child.on('exit', (code) => (code === 0 && !err ? res(out) : rej(new Error(`worker exit ${code}: ${err}`)))),
  )
}

function line(child: ChildProcess, want: string): Promise<void> {
  let out = ''
  return new Promise((res, rej) => {
    child.stdout!.on('data', (d) => {
      out += d
      if (out.includes(want)) res()
    })
    child.on('exit', (code) => rej(new Error(`worker exited ${code} before "${want}"`)))
  })
}

async function tryInChild(lock: string, waitMs: number): Promise<{ ok: boolean; ms?: number; name?: string; message?: string; exitCode?: number }> {
  return JSON.parse(await finish(worker('try', lock, String(waitMs))))
}

test('concurrent processes: no lost update', { timeout: 300_000 }, async (t) => {
  const procs = 20
  const incs = 50
  const lock = join(dir, 'count', '.state.lock')
  const counter = join(dir, 'count.txt')
  writeFileSync(counter, '0')
  const t0 = performance.now()
  await Promise.all(Array.from({ length: procs }, () => finish(worker('inc', lock, counter, String(incs)))))
  const ms = Math.round(performance.now() - t0)
  t.diagnostic(`contention: ${procs} processes x ${incs} locked increments in ${ms} ms`)
  assert.equal(Number(readFileSync(counter, 'utf8')), procs * incs)
})

test('a SIGKILLed holder releases the lock', { timeout: 60_000 }, async (t) => {
  const lock = join(dir, '.kill.lock')
  const holder = worker('hold', lock)
  await line(holder, 'held')
  await assert.rejects(acquire(lock, { waitMs: 200 }), (e: Error) => {
    assert.ok(e instanceof LockTimeoutError)
    assert.equal(e.message, `lock ${lock} held too long`)
    assert.equal(e.exitCode, 1)
    return true
  })
  const waiter = acquire(lock, { waitMs: 10_000 })
  await new Promise((r) => setTimeout(r, 300))
  const killed = performance.now()
  holder.kill('SIGKILL')
  const l = await waiter
  t.diagnostic(`waiter acquired ${Math.round(performance.now() - killed)} ms after SIGKILL`)
  l.release()
})

test('nesting in the CLI orders: .seq -> .state and .claim -> .state', { timeout: 60_000 }, async () => {
  const state = join(dir, 'nest', '.state.lock')
  for (const outer of ['.seq.lock', '.claim.lock']) {
    const outerPath = join(dir, 'nest', outer)
    await withLock(outerPath, () =>
      withLock(state, async () => {
        for (const held of [outerPath, state]) {
          const r = await tryInChild(held, 100)
          assert.equal(r.ok, false, `${held} must be held`)
          assert.equal(r.name, 'LockTimeoutError')
        }
      }),
    )
    for (const freed of [outerPath, state]) assert.equal((await tryInChild(freed, 5_000)).ok, true)
  }
})

test('re-entry throws instead of waiting forever', async () => {
  const lock = join(dir, '.reentry.lock')
  const l = await acquire(lock)
  await assert.rejects(acquire(lock, { waitMs: 100 }), (e: Error) => e instanceof LockError && /re-entry/.test(e.message))
  l.release()
  ;(await acquire(lock, { waitMs: 100 })).release()
})

test('a non-BUSY SQLite error is fatal, not retried', async () => {
  const lock = join(dir, '.garbage.lock')
  writeFileSync(lock + '.db', 'not a sqlite database '.repeat(20))
  const t0 = performance.now()
  await assert.rejects(acquire(lock, { waitMs: 5_000 }), (e: Error) =>
    e instanceof LockError && !(e instanceof LockTimeoutError) && e.message.startsWith(`lock ${lock}: `),
  )
  assert.ok(performance.now() - t0 < 2_000, 'fatal errors must not wait out the budget')
  await assert.rejects(acquire(lock, { waitMs: 100 }), (e: Error) => !/local filesystem/.test(e.message), 'not-a-database is not a filesystem error')
  for (const bad of ['.state.lock.db', '.state', 'state.json']) {
    await assert.rejects(acquire(join(dir, bad)), (e: Error) => e instanceof LockError && /name must end in \.lock/.test(e.message), bad)
  }
})

test('the wait budget: missing or NaN means the default, clamped to 0..570 s', async () => {
  assert.equal(waitBudget(), DEFAULT_WAIT_MS)
  assert.equal(waitBudget(NaN), DEFAULT_WAIT_MS)
  assert.equal(waitBudget(Infinity), MAX_WAIT_MS)
  assert.equal(waitBudget(-Infinity), 0)
  assert.equal(waitBudget(-5), 0)
  assert.equal(waitBudget(1_000_000), MAX_WAIT_MS)
  assert.equal(waitBudget(1234), 1234)
})

test('leftover Python 0-byte .lock files are unaffected', { timeout: 60_000 }, async () => {
  const d = join(dir, 'python')
  const oldLock = join(d, '.state.lock')
  await withLock(join(d, '.seq.lock'), () => {})
  for (const n of ['.state.lock', '.seq.lock', '.claim.lock']) writeFileSync(join(d, n), '')
  // A process holding flock on the old .state.lock, as the Python CLI did, does not block the new
  // .state.lock.db. flock(1) holds it here; without flock(1) only the 0-byte files are checked.
  if (spawnSync('flock', ['--version']).status === 0) {
    const holder = spawn('flock', ['-x', oldLock, 'sh', '-c', 'echo held; cat'], { stdio: ['pipe', 'pipe', 'inherit'] })
    try {
      await line(holder, 'held')
      await withLock(join(d, '.state.lock'), () => {}, { waitMs: 2_000 })
    } finally {
      holder.stdin?.end()
      holder.kill('SIGKILL')
    }
  } else {
    await withLock(join(d, '.state.lock'), () => {}, { waitMs: 2_000 })
  }
  for (const n of ['.state.lock', '.seq.lock', '.claim.lock']) assert.equal(statSync(join(d, n)).size, 0, n)
  assert.deepEqual(readdirSync(d).filter((n) => !n.endsWith('.lock.db')).sort(), ['.claim.lock', '.seq.lock', '.state.lock'])
})

test('nothing in src/ outside src/cli/lock.ts opens a *.lock.db file', () => {
  const src = join(ROOT, 'src')
  const offenders = readdirSync(src, { recursive: true })
    .map((f) => join(src, String(f)))
    .filter((f) => /\.[cm]?[jt]s$/.test(f) && relative(ROOT, f) !== join('src', 'cli', 'lock.ts'))
    .filter((f) => /lock\.db|LOCK_SUFFIX/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(ROOT, f))
  assert.deepEqual(offenders, [])
})
