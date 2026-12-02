// The Workflow script: build the run context, run the preflight, then dispatch by role.
import { LINES_SCHEMA, MISSING, MISSING_TYPES, agentAs } from './agents.ts'
import { helperMain, mergerMain } from './brokers.ts'
import { buildContext, type RunConfig, type RunContext } from './context.ts'
import { stopPrompt } from './prompts/coord.ts'
import { trackMain, workerMain } from './roles.ts'
import type { Runtime } from './runtime.ts'

// Before any work, every slim type this workflow uses must be installed: one one-word probe agent
// per role. A missing type stops the whole run (lw stop, so the other workflows wind down) instead
// of failing lane after lane, or killing a broker that lanes then wait on.
export function rolesUsed(c: Pick<RunConfig, 'ROLE' | 'HELPERS_DEF' | 'BRIEF'>) {
  if (c.ROLE === 'merger') return ['coord', 'merge', 'deliver']
  if (c.ROLE === 'helper') return ['coord', 'deliver'].concat(Object.values(c.HELPERS_DEF).filter((h: any) => !h.agentType).map((h: any) => h.role || 'scout'))
  return ['coord', c.BRIEF ? 'brief' : null, 'impl', 'review']
}
export async function preflight(ctx: RunContext) {
  const roles = [...new Set(rolesUsed(ctx).filter(r => r && !ctx.DEFAULT_OK.has(r)))]
  const missing = []
  for (const r of roles) {
    try {
      await agentAs(ctx, r, 'Reply with the single word OK. Use no tool.', { label: `probe:${r}`, phase: 'Coordinate', effort: 'low' })
    } catch (e) {
      if (!String(e).includes(MISSING)) throw e
      missing.push(r)
    }
  }
  if (!missing.length) return
  if (!missing.includes('coord')) {
    await agentAs(ctx, 'coord', stopPrompt(ctx, false), { label: 'stop', phase: 'Coordinate', effort: 'low', schema: LINES_SCHEMA }).catch(() => null)
  }
  throw new Error(MISSING + missing.map(r => MISSING_TYPES(ctx, r)).join(' '))
}

// The Workflow script's entry: the built engine/lanes.js ends with
// `return await __lw.main({ agent, parallel, log, phase }, args)`.
export async function main(rt: Runtime, args: any) {
  const ctx = buildContext(args, rt)
  await preflight(ctx)

  if (ctx.ROLE === 'merger') return await mergerMain(ctx)
  if (ctx.ROLE === 'helper') return await helperMain(ctx)
  if (ctx.ROLE === 'worker') return await workerMain(ctx)
  return await trackMain(ctx)
}
