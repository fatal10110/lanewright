// Clocks and waits of the run-state commands (the old Python CLI: now, wait_secs, POLL): every wait is capped
// at MAX_WAIT so one call fits in a 10-minute Bash tool timeout, polls sleep LW_POLL seconds, and
// the locks a call takes wait out of one budget of its own.
import { setTimeout as sleep } from 'node:timers/promises'
import { MAX_WAIT } from '../shared/names.ts'
import { pollSecs } from './config.ts'
import type { Env } from './config.ts'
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
