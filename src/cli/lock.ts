// Inter-process locks on node:sqlite exclusive transactions (replaces Python's fcntl.flock).
//
// Callers name a lock by the old Python lock path (`<dir>/.state.lock`, `.seq.lock`, `.claim.lock`,
// `locks/.<name>.lock`); this module alone maps it to its SQLite database file, the same path plus
// `.db` (`<dir>/.state.lock.db`), so Python's 0-byte `.lock` files are never touched. Acquire opens the
// file once per process (the handle is cached), sets `PRAGMA busy_timeout` and
// `PRAGMA journal_mode=DELETE` (never WAL), then runs `BEGIN EXCLUSIVE`; release runs `COMMIT`.
// SQLite holds POSIX fcntl locks, which the kernel drops when the process dies, so a killed holder
// never leaves a stale lock and nothing here detects or breaks one.
//
// Rules this module enforces (docs/history/refactor-plan.md, "Locks"):
// - Exactly one handle per lock file per process. Closing any descriptor of a file drops all of
//   the process's fcntl locks on it, so nothing outside this module may name or open a `*.lock.db`
//   file (tests/cli/lock.test.ts checks src/ for it). A name that does not end in `.lock` is refused.
// - A second acquire of a lock this process already holds (or is waiting for) throws LockError:
//   SQLite would answer SQLITE_BUSY forever.
// - SQLITE_BUSY is retried until the call's wait budget runs out (`waitMs`, default 60 s when
//   missing or NaN, never more than 570 s so a command stays inside the Bash tool's 600 s timeout); then
//   LockTimeoutError, "lock <path> held too long", whose `exitCode` is 1 for the CLI to exit with.
// - Any other SQLite error (for example ENOLCK on NFS or FUSE, or a file that is not a database)
//   is fatal: LockError, naming the lock. The state directory must be on a local filesystem; an
//   I/O or locking-protocol error says so.
//
// The wait is async: each attempt blocks for at most BUSY_SLICE_MS inside SQLite's busy handler,
// then the event loop runs for POLL_MS before the next attempt.
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'

export const LOCK_NAME_SUFFIX = '.lock'
const DB_SUFFIX = '.db'
export const DEFAULT_WAIT_MS = 60_000
export const MAX_WAIT_MS = 570_000
const BUSY_SLICE_MS = 20
const POLL_MS = 25
const SQLITE_BUSY = 5
// Primary result codes that point at the filesystem (fcntl locks unsupported or broken).
const FS_ERRORS = new Set([10 /* IOERR, e.g. IOERR_LOCK on ENOLCK */, 15 /* PROTOCOL */, 22 /* NOLFS */])

/** A lock could not be used: re-entry, a bad name, or a SQLite error other than SQLITE_BUSY. */
export class LockError extends Error {
  override name = 'LockError'
  readonly exitCode: number = 1
}

/** The lock stayed held by another process for the whole wait budget. */
export class LockTimeoutError extends LockError {
  override name = 'LockTimeoutError'
  readonly lock: string
  constructor(lock: string) {
    super(`lock ${lock} held too long`)
    this.lock = lock
  }
}

export interface LockOptions {
  /** The call's remaining wait budget in milliseconds; default 60 s, capped at 570 s. */
  waitMs?: number
}

export interface Lock {
  readonly path: string
  release(): void
}

interface Handle {
  db: DatabaseSync
  ready: boolean
}

const handles = new Map<string, Handle>()
const busy = new Set<string>()

function isBusy(err: unknown): boolean {
  const e = err as { errcode?: unknown; message?: unknown }
  if (typeof e?.errcode === 'number') return (e.errcode & 0xff) === SQLITE_BUSY
  return typeof e?.message === 'string' && e.message.includes('database is locked')
}

function fatal(path: string, err: unknown): LockError {
  const msg = err instanceof Error ? err.message : String(err)
  const code = (err as { errcode?: unknown })?.errcode
  const hint = typeof code === 'number' && FS_ERRORS.has(code & 0xff) ? ' (the state directory must be on a local filesystem)' : ''
  return new LockError(`lock ${path}: ${msg}${hint}`)
}

/** The wait budget in milliseconds for a `waitMs` option: missing or NaN means 60 s, clamped to 0..570 s. */
export function waitBudget(waitMs?: number): number {
  if (waitMs === undefined || Number.isNaN(waitMs)) return DEFAULT_WAIT_MS
  return Math.min(Math.max(waitMs, 0), MAX_WAIT_MS)
}

function handle(path: string): Handle {
  let h = handles.get(path)
  if (!h) {
    mkdirSync(dirname(path), { recursive: true })
    const db = new DatabaseSync(path)
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_SLICE_MS}`)
    } catch (err) {
      db.close() // never leave an uncached descriptor for GC to close later
      throw err
    }
    h = { db, ready: false }
    handles.set(path, h)
  }
  return h
}

/** One attempt: true when the lock was taken, false on SQLITE_BUSY; any other error throws. */
function attempt(h: Handle): boolean {
  try {
    if (!h.ready) {
      // Reads the database header, so it can meet SQLITE_BUSY too.
      h.db.exec('PRAGMA journal_mode = DELETE')
      h.ready = true
    }
    h.db.exec('BEGIN EXCLUSIVE')
    return true
  } catch (err) {
    if (isBusy(err)) return false
    throw err
  }
}

/** Takes the lock named by `file` (an old Python lock path ending in `.lock`), waiting up to the call's budget. */
export async function acquire(file: string, opts: LockOptions = {}): Promise<Lock> {
  if (!file.endsWith(LOCK_NAME_SUFFIX)) throw new LockError(`lock ${file}: name must end in ${LOCK_NAME_SUFFIX}`)
  const path = resolve(file) + DB_SUFFIX
  if (busy.has(path)) throw new LockError(`lock ${file}: already held or awaited by this process (re-entry)`)
  const budget = waitBudget(opts.waitMs)
  busy.add(path)
  try {
    const h = handle(path)
    const deadline = performance.now() + budget
    for (;;) {
      if (attempt(h)) break
      if (performance.now() >= deadline) throw new LockTimeoutError(file)
      await sleep(POLL_MS)
    }
    let held = true
    return {
      path: file,
      release() {
        if (!held) return
        held = false
        try {
          h.db.exec('COMMIT')
        } catch (err) {
          throw fatal(file, err)
        } finally {
          busy.delete(path)
        }
      },
    }
  } catch (err) {
    busy.delete(path)
    if (err instanceof LockError) throw err
    throw fatal(file, err)
  }
}

/** Runs `fn` while holding the lock at `file`, releasing it however `fn` ends. */
export async function withLock<T>(file: string, fn: () => T | Promise<T>, opts: LockOptions = {}): Promise<T> {
  const lock = await acquire(file, opts)
  try {
    return await fn()
  } finally {
    lock.release()
  }
}
