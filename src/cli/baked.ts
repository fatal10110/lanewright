// What `lw engine` records about the copy it wrote (<run>/engine.json), and whether that copy still
// matches the run's stored plan. The engine reads no files, so the comparison happens here.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { exists, readJson } from './fsx.ts'
import { runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { addedLanes, runPlan } from './plan.ts'

export const planHash = (plan: unknown): string => createHash('sha256').update(JSON.stringify(plan), 'utf8').digest('hex').slice(0, 16)

export const copyRecord = (ctx: Ctx, run: unknown): string => join(runDir(ctx, run), 'engine.json')

/**
 * The run's plan without the lanes lw plan add added after the copy was written (`had`: the ones
 * added before): a copy reads those from the stored plan, so adding them does not make it stale.
 */
function withoutAdded(ctx: Ctx, run: unknown, had: unknown): unknown {
  const plan = runPlan(ctx, run)
  const before = new Set(Array.isArray(had) ? had : [])
  const later = new Set(addedLanes(ctx, run).filter((s) => !before.has(s)))
  if (!later.size || !Array.isArray(plan.lanes)) return plan
  return { ...plan, lanes: plan.lanes.filter((l) => !later.has(String((l as { slug?: unknown } | null)?.slug))) }
}

/** The last written copy, when it is still there and its plan is no longer the run's plan.json. */
export function staleEngine(ctx: Ctx, run: unknown): { file: string, plan_hash: string, stored_plan_hash: string } | null {
  const rec = readJson(copyRecord(ctx, run), null) as Record<string, unknown> | null
  if (!rec || typeof rec.file !== 'string' || typeof rec.plan_hash !== 'string' || !exists(rec.file)) return null
  const stored = planHash(withoutAdded(ctx, run, rec.added))
  return stored === rec.plan_hash ? null : { file: rec.file, plan_hash: rec.plan_hash, stored_plan_hash: stored }
}
