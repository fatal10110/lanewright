// The Workflow script: build the run context, run the preflight, then dispatch by role.
import type { Baked } from '../shared/baked.ts'
import { LINES_SCHEMA, MISSING, MISSING_TYPES, agentAs, confirmedStep, echoed } from './agents.ts'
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
    // Cleanup before the throw below: the answer is checked and a miss run once more; the error is thrown either way.
    const st = await confirmedStep(ctx, { label: 'stop', phase: 'Coordinate', who: 'preflight', output: 'lw stop', field: 'stop', prompt: stopPrompt(ctx), schema: LINES_SCHEMA, check: e => echoed(e, 'stop', v => v === true) })
    if (!st.confirmed) ctx.rt.log('preflight: the stop agent twice returned without the output of lw stop; the run is not marked stopped')
  }
  throw new Error(MISSING + missing.map(r => MISSING_TYPES(ctx, r)).join(' '))
}

// The Workflow script's entry: the built engine/lanes.js ends with
// `return await __lw.main({ agent, parallel, log, phase }, args, LW_BAKED)`; LW_BAKED is null unless
// `lw engine` wrote the copy.
export async function main(rt: Runtime, args: any, baked?: Baked | null) {
  const ctx = buildContext(args, rt, baked)
  if (baked) {
    const own = ['plan', 'profile'].filter(k => ctx.A[k])
    rt.log(`engine copy: lanewright ${baked.version}, run ${baked.run}, plan ${baked.planHash}` + (own.length ? ` (the launch args' ${own.join(' and ')} win over the copy's)` : ''))
  }
  if (ctx.PROBE) await preflight(ctx)

  if (ctx.ROLE === 'merger') return await mergerMain(ctx)
  if (ctx.ROLE === 'helper') return await helperMain(ctx)
  if (ctx.ROLE === 'worker') return await workerMain(ctx)
  return await trackMain(ctx)
}
