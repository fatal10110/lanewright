// Processes the CLI starts and watches (the old Python CLI: proc_started, pid_alive, session_pids, kill_session):
// the detached worktree setup and local gate checks, each the leader of a session of its own, and
// the shell quoting of the commands they run. /proc is read where it exists; ps, pgrep and pkill
// are the fallbacks (each with a 30 s timeout), and kill(2) on the leader's process group the
// last one, so a system without procps still works, on Linux and on macOS (no /proc, and a pgrep
// and pkill without -s).
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { closeSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { exists } from './fsx.ts'

const PS_TIMEOUT_MS = 30_000

const hasProc = (): boolean => exists('/proc/self/stat')

/** The fields of /proc/<pid>/stat after the command name: [state, ppid, pgrp, session, ...]; null when unreadable. */
function statFields(pid: number | string): string[] | null {
  let text: string
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return null
  }
  const i = text.lastIndexOf(')')
  if (i < 0) return null
  const f = text.slice(i + 1).trim().split(/\s+/)
  return f.length > 19 ? f : null
}

function toPid(pid: unknown): number | null {
  if (typeof pid === 'number') return Number.isInteger(pid) ? pid : Math.trunc(pid)
  if (typeof pid === 'string' && /^\s*[+-]?\d+\s*$/.test(pid)) return Number.parseInt(pid, 10)
  return null
}

/** Run a procps tool; null when it cannot run (missing, or timed out). */
function procps(cmd: string, args: string[]): { code: number, stdout: string } | null {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.error || r.status === null) return null
  return { code: r.status, stdout: r.stdout }
}

/**
 * A live process's start time: null if it is gone or a zombie, '' if it runs but its start time
 * cannot be read (no /proc and no ps), so a caller falls back to the group check alone.
 */
export function procStarted(pid: unknown): string | null {
  const p = toPid(pid)
  if (p === null) return null
  if (hasProc()) {
    const f = statFields(p)
    if (f === null) return null
    return f[0] === 'Z' ? null : f[19] // state, then starttime (clock ticks)
  }
  // One -o per column: BSD ps (macOS) reads everything after '=' as the header, commas included.
  const r = procps('ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(p)])
  if (r === null) return ''
  const line = r.stdout.trim()
  if (r.code !== 0 || !line || line.startsWith('Z')) return null
  const sp = line.search(/\s/)
  return sp < 0 ? '' : line.slice(sp).trim()
}

/** A process's group: null when it is gone, undefined when it cannot be read (no /proc, no ps). */
function readPgid(pid: number): number | null | undefined {
  if (pid <= 0) return null
  if (hasProc()) {
    const f = statFields(pid)
    return f === null ? null : Number(f[2])
  }
  const r = procps('ps', ['-o', 'pgid=', '-p', String(pid)])
  if (r === null) return undefined
  if (r.code !== 0 || !/^\s*\d+\s*$/.test(r.stdout)) return null
  return Number(r.stdout.trim())
}

/** os.getpgid(): field 5 of /proc/<pid>/stat, else `ps -o pgid=`; null when the process is gone or neither can be read. */
export function getpgid(pid: number): number | null {
  return readPgid(pid) ?? null
}

/** kill(pid, 0): the process exists (EPERM: it exists but belongs to someone else). */
export function signalable(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * True if pid runs (not a zombie), still leads its own process group (a detached setup or gate
 * does) and, when its saved start time is given, is the same process, not a reused pid.
 */
export function pidAlive(pid: unknown, started?: unknown): boolean {
  const p = toPid(pid)
  if (p === null || p <= 0) return false
  const g = readPgid(p)
  // Unreadable group (no /proc, no ps): a live group numbered p stands in, since a pid is not
  // reused while a process group of that number exists.
  if (g === undefined ? !(signalable(p) && signalable(-p)) : g !== p) return false
  const now = procStarted(p)
  return now !== null && (!started || !now || now === started)
}

/** The pids in session sid, from /proc where it exists; null when it cannot be listed. */
export function sessionPids(sid: number): number[] | null {
  if (!hasProc()) return null
  const pids: number[] = []
  let names: string[]
  try {
    names = readdirSync('/proc')
  } catch {
    return null
  }
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue
    const f = statFields(name)
    if (f !== null && f[3] === String(sid) && f[0] !== 'Z') pids.push(Number(name)) // field 6: the session id
  }
  return pids.sort((x, y) => x - y)
}

/**
 * Something of session sid still runs. No /proc: `pgrep -s`, where it finds the session, else the
 * leader's process group (macOS's pgrep has no -s and finds nothing).
 */
export function sessionAlive(sid: number): boolean {
  const pids = sessionPids(sid)
  if (pids !== null) return pids.length > 0
  if (procps('pgrep', ['-s', String(sid)])?.code === 0) return true
  return signalable(-sid)
}

/**
 * Stop every process of the session a detached gate or setup started (sid is its leader's pid),
 * whatever process group a command moved itself to inside it. No /proc: `pkill -s` (where it
 * works) and a signal to the leader's process group, which the gate and setup commands share.
 */
export async function killSession(sidIn: unknown): Promise<void> {
  const sid = toPid(sidIn)
  if (sid === null || sid <= 1) return
  for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
    const pids = sessionPids(sid)
    if (pids !== null) {
      for (const pid of pids) {
        try {
          process.kill(pid, sig)
        } catch {
          // gone already
        }
      }
    } else {
      procps('pkill', [`-${sig.slice(3)}`, '-s', String(sid)])
      try {
        process.kill(-sid, sig)
      } catch {
        // gone already
      }
    }
    for (let i = 0; i < 50; i++) {
      if (!sessionAlive(sid)) return
      await sleep(100)
    }
  }
}

/** shlex.quote(): a POSIX shell word. */
export function shellQuote(s: string): string {
  if (s === '') return "''"
  if (/^[\w@%+=:,./-]+$/.test(s)) return s
  return `'${s.replaceAll("'", `'"'"'`)}'`
}

export interface Detached {
  pid: number
  child: ChildProcess
  /** Resolves when the child exits (only while this process still runs). */
  exited: Promise<void>
  /** True once the child has exited. */
  done: () => boolean
}

/**
 * Start `bash -c script` detached, in a session of its own (start_new_session=True), stdin from
 * /dev/null and stdout and stderr to `logFile` (truncated), then unref it, so this call can end
 * while it runs and a killed agent call does not kill it.
 */
export function spawnDetached(script: string, opts: { cwd: string, logFile: string, env?: NodeJS.ProcessEnv }): Detached {
  const fd = openSync(opts.logFile, 'w')
  let child: ChildProcess
  try {
    child = spawn('bash', ['-c', script], { cwd: opts.cwd, detached: true, stdio: ['ignore', fd, fd], env: opts.env ?? process.env })
  } finally {
    closeSync(fd)
  }
  let finished = false
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      finished = true
      resolve()
    })
    child.once('error', () => {
      finished = true
      resolve()
    })
  })
  child.unref()
  if (child.pid === undefined) throw new Error('bash: could not start')
  return { pid: child.pid, child, exited, done: () => finished }
}

/**
 * Wait for a detached child to exit, at most `ms`. The child is unref'd, so a pending exit alone
 * would not keep this process running: a timer does, and is cancelled once the child is gone.
 */
export async function awaitExit(d: Detached, ms: number): Promise<void> {
  if (d.done()) return
  const ac = new AbortController()
  await Promise.race([d.exited, sleep(ms, undefined, { signal: ac.signal }).catch(() => undefined)])
  ac.abort()
}
