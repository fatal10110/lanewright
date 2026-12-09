// The Workflow script: build the run context, run the preflight, then dispatch by role.
import { LINES_SCHEMA, MISSING, MISSING_TYPES, agentAs } from './agents.ts'
import { helperMain, mergerMain } from './brokers.ts'
import { buildContext, type RunConfig, type RunContext } from './context.ts'
import { stopPrompt } from './prompts/coord.ts'
import { trackMain, workerMain } from './roles.ts'
import type { Runtime } from './runtime.ts'

// Before any work, every slim type the run uses must be installed: one one-word probe agent per
// role. A missing type stops the whole run (lw stop, so the other workflows wind down) instead of
// failing lane after lane, or killing a broker that lanes then wait on. Agent types are session-wide,
// so one workflow of a launch probes (args.probe, default true; the run skill passes false to the
// others) and it probes every role the run uses, not only its own (a worker does not use merge); only a
// standalone helper broker, which runs no lane, keeps to its own roles.
export function rolesUsed(c: Pick<RunConfig, 'ROLE' | 'HELPERS_DEF' | 'BRIEF'>) {
  const helpers = Object.values(c.HELPERS_DEF).filter((h: any) => !h.agentType).map((h: any) => h.role || 'scout')
  // A standalone helper broker (no lane, no merge) checks only the roles it runs.
  if (c.ROLE === 'helper') return ['coord', 'deliver'].concat(helpers)
  return ['coord', 'merge', 'deliver', c.BRIEF ? 'brief' : null, 'impl', 'review'].concat(helpers)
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
    await agentAs(ctx, 'coord', stopPrompt(ctx, false), { label: 'stop', phase: 'Coordinate', schema: LINES_SCHEMA }).catch(() => null)
  }
  throw new Error(MISSING + missing.map(r => MISSING_TYPES(ctx, r)).join(' '))
}

// The Workflow script's entry: the built engine/lanes.js ends with
// `return await __lw.main({ agent, parallel, log, phase }, args)`.
export async function main(rt: Runtime, args: any) {
  const ctx = buildContext(args, rt)
  if (ctx.PROBE) await preflight(ctx)

  if (ctx.ROLE === 'merger') return await mergerMain(ctx)
  if (ctx.ROLE === 'helper') return await helperMain(ctx)
  if (ctx.ROLE === 'worker') return await workerMain(ctx)
  return await trackMain(ctx)
}
