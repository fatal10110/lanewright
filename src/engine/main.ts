// The Workflow script: dispatch by role after the preflight.
import { setRuntime, type Runtime } from './runtime.ts'
import { LINES_SCHEMA, MISSING, MISSING_TYPES, agentAs } from './agents.ts'
import { helperMain, mergerMain } from './brokers.ts'
import { BRIEF, DEFAULT_OK, HELPERS_DEF, MB, ROLE, RUN, initContext } from './context.ts'
import { trackMain, workerMain } from './roles.ts'
import { initHotLocks } from './sync.ts'

// Before any work, every slim type this workflow uses must be installed: one one-word probe agent
// per role. A missing type stops the whole run (lw stop, so the other workflows wind down) instead
// of failing lane after lane, or killing a broker that lanes then wait on.
export function rolesUsed() {
  if (ROLE === 'merger') return ['coord', 'merge', 'deliver']
  if (ROLE === 'helper') return ['coord', 'deliver'].concat(Object.values(HELPERS_DEF).filter((h: any) => !h.agentType).map((h: any) => h.role || 'scout'))
  return ['coord', BRIEF ? 'brief' : null, 'impl', 'review']
}
export async function preflight() {
  const roles = [...new Set(rolesUsed().filter(r => r && !DEFAULT_OK.has(r)))]
  const missing = []
  for (const r of roles) {
    try {
      await agentAs(r, 'Reply with the single word OK. Use no tool.', { label: `probe:${r}`, phase: 'Coordinate', effort: 'low' })
    } catch (e) {
      if (!String(e).includes(MISSING)) throw e
      missing.push(r)
    }
  }
  if (!missing.length) return
  if (!missing.includes('coord')) {
    await agentAs('coord', `Run only this Bash command (timeout 600000), copied exactly, and return lines []: ${MB} stop --run ${RUN}`, { label: 'stop', phase: 'Coordinate', effort: 'low', schema: LINES_SCHEMA }).catch(() => null)
  }
  throw new Error(MISSING + missing.map(MISSING_TYPES).join(' '))
}

// The Workflow script's entry: the built engine/lanes.js ends with
// `return await __lw.main({ agent, parallel, log, phase }, args)`.
export async function main(api: Runtime, args: any) {
  setRuntime(api)
  initContext(args)
  initHotLocks()
  await preflight()

  if (ROLE === 'merger') return await mergerMain()
  if (ROLE === 'helper') return await helperMain()
  if (ROLE === 'worker') return await workerMain()
  return await trackMain()
}
