// Clocks and waits of the run-state commands (the old Python CLI: now, wait_secs, POLL): every wait is capped
// at MAX_WAIT so one call fits in a 10-minute Bash tool timeout, polls sleep LW_POLL seconds, and
// the locks a call takes wait out of one budget of its own.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { MAX_WAIT } from '../shared/names.ts'
import { pollSecs } from './config.ts'
import type { Env } from './config.ts'
import { readJson, writeAtomic } from './fsx.ts'
import { runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { DEFAULT_WAIT_MS, withLock } from './lock.ts'

/** time.time(): seconds since the epoch, with a fraction. */
export const nowSecs = (): number => Date.now() / 1000

/** round(time.time()): whole seconds (`ts` and `updated` fields). */
export const nowRounded = (): number => Math.round(nowSecs())

/** A --wait or --secs value clamped to 0..MAX_WAIT seconds (NaN: 0). */
export function waitSecs(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (Number.isNaN(n)) return 0
  return Math.max(0, Math.min(n, MAX_WAIT))
}

/** Sleep one poll interval (LW_POLL seconds, default 3) without blocking the event loop. */
export async function poll(env: Env): Promise<void> {
  await sleep(pollSecs(env) * 1000)
}

/** A wait that starts within this many seconds of the previous one's end was sent in the same response (LW_WAIT_GAP). */
const WAIT_GAP_SECS = 0.8

export interface SharedWait {
  /** How long this call may wait. */
  secs: number
  /** Record the end of the wait; call it just before printing. */
  end: () => void
  /** What an unfinished result adds when the budget cut this wait short. */
  note: () => { running?: true, note?: string }
}

/**
 * The waits an agent sends in one response run one after another, and together they could outlast
 * its prompt cache: they share one time budget, the first one's. `key` names the agent. A call that
 * does not wait (0) neither spends nor renews a budget. The result is still checked once when the
 * budget is used up, so a finished command or a queued message is reported.
 */
export function sharedWait(ctx: Ctx, run: unknown, key: string, secs: unknown): SharedWait {
  const wanted = waitSecs(secs)
  if (wanted <= 0) return { secs: 0, end: () => {}, note: () => ({}) }
  const dir = join(runDir(ctx, run), 'waits')
  const file = join(dir, `${key.replace(/[^A-Za-z0-9._-]/g, '-')}.json`)
  const prev = readJson(file, null) as { start?: number, budget?: number, end?: number } | null
  const set = Number(ctx.env.LW_WAIT_GAP ?? '')
  const gap = ctx.env.LW_WAIT_GAP && !Number.isNaN(set) ? set : WAIT_GAP_SECS
  // performance.timeOrigin: when this process started, so its start-up is not counted in the gap.
  const joined = typeof prev?.end === 'number' && typeof prev.start === 'number' && typeof prev.budget === 'number'
    && performance.timeOrigin / 1000 - prev.end < gap
  const start = joined ? prev.start! : nowSecs()
  const budget = joined ? prev.budget! : wanted
  const left = Math.max(0, Math.min(wanted, start + budget - nowSecs()))
  const cut = joined && left < wanted
  return {
    secs: left,
    end: () => {
      mkdirSync(dir, { recursive: true })
      writeAtomic(file, JSON.stringify({ start, budget, end: nowSecs() }))
    },
    note: () => (cut ? { running: true, note: 'the waits of one response share one time budget, and it is used up: send the next wait alone, in its own response' } : {}),
  }
}

/** Every lock acquisition gets at least this long, so a call near its deadline still gets a lock held for milliseconds. */
const LOCK_FLOOR_MS = 5_000

/**
 * The lock wait budget of one call (docs/history/refactor-plan.md, "Locks"): its --wait, at least 60 s (a
 * command with no --wait, or --wait 0, still waits for a busy lock), counted from the call's start
 * and never past MAX_WAIT; each acquisition gets what is left, but at least LOCK_FLOOR_MS. A call
 * therefore ends within MAX_WAIT + 5 s, inside the Bash tool's 600 s timeout.
 */
export class LockBudget {
  private readonly end: number
  constructor(waitS: number = 0) {
    const total = Math.min(Math.max(waitSecs(waitS) * 1000, DEFAULT_WAIT_MS), MAX_WAIT * 1000)
    this.end = performance.now() + total
  }

  ms(): number {
    return Math.max(this.end - performance.now(), LOCK_FLOOR_MS)
  }

  /** Run `fn` holding the lock named by `file` (an old Python lock path ending in `.lock`). */
  with<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
    return withLock(file, fn, { waitMs: this.ms() })
  }
}
