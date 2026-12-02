// ---------------------------------------------------------------------------
// Concurrency helpers
// ---------------------------------------------------------------------------
import type { RunContext } from './context.ts'

/** Runs fn once a slot is free: at most n at a time, in arrival order. */
export type Sem = <R>(fn: () => Promise<R> | R) => Promise<R>

export function sem(n: number): Sem {
  let active = 0
  const q: Array<(v?: unknown) => void> = []
  return async (fn: any) => {
    if (active < n) active++
    else await new Promise(r => q.push(r))
    try { return await fn() } finally {
      const nx = q.shift()
      if (nx) nx(); else active--
    }
  }
}

/** Runs fn holding the run's lock of every hot group, taken in sorted order (no deadlock). */
export function withHot(ctx: Pick<RunContext, 'hotLocks'>, groups: any, fn: any) {
  const gs = [...groups].sort()
  const step = (i: any): any => i >= gs.length ? fn() : ctx.hotLocks[gs[i]]!(() => step(i + 1))
  return step(0)
}
