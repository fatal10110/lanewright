// What `lw engine` records about the copy it wrote (<run>/engine.json), and whether that copy still
// matches the run's stored plan. The engine reads no files, so the comparison happens here.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { exists, readJson } from './fsx.ts'
import { runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { runPlan } from './plan.ts'

export const planHash = (plan: unknown): string => createHash('sha256').update(JSON.stringify(plan), 'utf8').digest('hex').slice(0, 16)

export const copyRecord = (ctx: Ctx, run: unknown): string => join(runDir(ctx, run), 'engine.json')

/** The last written copy, when it is still there and its plan is no longer the run's plan.json. */
export function staleEngine(ctx: Ctx, run: unknown): { file: string, plan_hash: string, stored_plan_hash: string } | null {
  const rec = readJson(copyRecord(ctx, run), null) as Record<string, unknown> | null
  if (!rec || typeof rec.file !== 'string' || typeof rec.plan_hash !== 'string' || !exists(rec.file)) return null
  const stored = planHash(runPlan(ctx, run))
  return stored === rec.plan_hash ? null : { file: rec.file, plan_hash: rec.plan_hash, stored_plan_hash: stored }
}
