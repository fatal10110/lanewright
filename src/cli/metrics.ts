// The optional run event log (profile `metrics`): one JSON line per `lw` call that has a `--run`,
// and one per change of a lane's status, stage, round or pr, appended to <state>/<run>/metrics.jsonl.
// This module is the only place that opens the file. Each line is one O_APPEND write, no lock. Only
// names and ids are logged (command, lane, role, kind, id, counts, seconds), never prompt text,
// questions, answers or notes. Off (the default): nothing is created or written. A write that
// fails is dropped: logging must never change a command's output or exit code.
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ID_RE, NAME_RE, SLUG_RE } from '../shared/names.ts'
import type { Args } from './args.ts'
import type { Ctx, Streams } from './io.ts'
import { nowSecs } from './wait.ts'

type Fields = Record<string, unknown>

export const METRICS_FILE = 'metrics.jsonl'

/** The state keys logged as events. */
const STATE_KEYS = ['status', 'stage', 'round', 'pr'] as const

const secs = (n: number) => Math.round(n * 1000) / 1000

/** A string that is a plain name or id, else undefined. */
function token(v: unknown, re: RegExp): string | undefined {
  return typeof v === 'string' && re.test(v) ? v : undefined
}

/** Append one line to the run's log. `run` that is not a run id: nothing is written. */
function append(ctx: Ctx, run: unknown, fields: Fields): void {
  const state = ctx.config.state
  if (!ctx.config.metrics || state === null || token(run, NAME_RE) === undefined) return
  try {
    const dir = join(state, run as string)
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, METRICS_FILE), `${JSON.stringify({ ts: secs(nowSecs()), ...fields })}\n`)
  } catch {
    // dropped on purpose
  }
}

/** Log the status, stage, round and pr a state write changed (`old`: the state before it). */
export function logStateChange(ctx: Ctx, run: unknown, lane: unknown, changes: Fields, old: Fields): void {
  if (!ctx.config.metrics) return
  const ev: Fields = {}
  for (const k of STATE_KEYS) {
    if (!Object.hasOwn(changes, k)) continue
    const v = changes[k]
    if (v === old[k]) continue
    if (typeof v === 'number' || token(v, ID_RE) !== undefined) ev[k] = v
  }
  if (Object.keys(ev).length === 0) return
  append(ctx, run, { ev: 'state', lane: token(lane, SLUG_RE), ...ev })
}

/** What a printed result says about how the call went. */
function outcomeOf(printed: unknown, code: number): string {
  if (code !== 0) return 'error'
  if (printed === null || typeof printed !== 'object' || Array.isArray(printed)) return 'ok'
  const o = printed as Fields
  const setup = o.setup
  if (Array.isArray(o.messages) && o.messages.length > 0) return 'messages'
  if (o.stop === true) return 'stop'
  if (o.timeout === true) return 'timeout'
  if (o.pending === true || (setup !== null && typeof setup === 'object' && (setup as Fields).pending === true)) return 'pending'
  return 'ok'
}

/** The lane and role a command line names: `--lane`, and the role from `--box`, `--from`, `--broker`, `--worker`. */
function who(a: Args): Fields {
  const f: Fields = {}
  let lane = token(a.lane, SLUG_RE)
  let role: string | undefined
  if (typeof a.sender === 'string') {
    const [l, r] = a.sender.split('/')
    lane ??= token(l, SLUG_RE)
    role = token(r, NAME_RE)
  }
  role ??= token(a.box, NAME_RE) ?? token(a.broker, NAME_RE)
  const worker = token(a.worker, NAME_RE)
  if (worker !== undefined) role ??= 'worker'
  if (lane !== undefined) f.lane = lane
  if (role !== undefined) f.role = role
  if (worker !== undefined) f.worker = worker
  return f
}

export interface CallLog {
  /** The streams the command must print to: they pass everything on and keep the last result. */
  io: Streams
  /** Log the call with its exit code. */
  end: (code: number) => void
}

/** Start logging a call: null when metrics are off or the command has no run. */
export function beginCall(ctx: Ctx, a: Args): CallLog | null {
  if (!ctx.config.metrics || ctx.stopRun === null) return null
  const t0 = performance.now()
  const real = ctx.io
  let last = ''
  const io: Streams = {
    stdout: (text) => {
      last = text
      real.stdout(text)
    },
    stderr: (text) => real.stderr(text),
  }
  return {
    io,
    end: (code) => {
      let printed: unknown = null
      try {
        printed = JSON.parse(last)
      } catch {
        // not a result object
      }
      const f: Fields = { cmd: a.cmd, ...who(a) }
      if (a.peek === true) f.peek = true
      const kind = token(a.kind, NAME_RE)
      if (kind !== undefined) f.kind = kind
      const id = token(a.id, ID_RE) ?? token((printed as Fields | null)?.id, ID_RE)
      if (id !== undefined) f.id = id
      if (typeof a.wait === 'number') f.wait = a.wait
      f.took = secs((performance.now() - t0) / 1000)
      f.outcome = outcomeOf(printed, code)
      f.code = code
      append(ctx, ctx.stopRun, f)
    },
  }
}
