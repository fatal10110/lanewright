// ---------------------------------------------------------------------------
// Concurrency helpers
// ---------------------------------------------------------------------------
import { ALL_LANES } from './context.ts'

export function sem(n: any) {
  let active = 0
  const q: any = []
  return async (fn: any) => {
    if (active < n) active++
    else await new Promise(r => q.push(r))
    try { return await fn() } finally {
      const nx = q.shift()
      if (nx) nx(); else active--
    }
  }
}
export const hotLocks: any = {}
export function initHotLocks() {
  for (const L of ALL_LANES) for (const h of (L.hot || [])) if (!hotLocks[h]) hotLocks[h] = sem(1)
}
export function withHot(groups: any, fn: any) {
  const gs = [...groups].sort()
  const step = (i: any) => i >= gs.length ? fn() : hotLocks[gs[i]](() => step(i + 1))
  return step(0)
}
