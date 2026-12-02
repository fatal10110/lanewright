// `lw stopcheck`: lets tools an agent runs anyway carry a run's stop signal, so no agent spends a
// turn of its own checking for it. The rest of the run coordination (lock, barrier, stop, resume,
// pause) comes with the run state.
import { dirname, join, sep } from 'node:path'
import { reviewWorktreeName } from '../shared/names.ts'
import type { Args } from './args.ts'
import { globSorted, readJson, resolvePath } from './fsx.ts'
import type { Ctx } from './io.ts'
import { CliError } from './errors.ts'
import { STATE_REQUIRED } from './config.ts'

/** '### STOP ...' when a path lies in a lane (or review) worktree of a run that is stopping, else ''. */
export function stopBanner(state: string, paths: readonly string[], cwd: string = process.cwd()): string {
  const stopping = globSorted(state, '*/STOP')
  if (!stopping.length) return ''
  const want = paths.filter((p) => p).map((p) => resolvePath(p, cwd))
  for (const stop of stopping) {
    const runDir = dirname(stop)
    for (const st of globSorted(runDir, 'lanes/*/state.json')) {
      const data = readJson(st, {})
      const wt = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>).worktree : null
      if (!wt || typeof wt !== 'string') continue
      const lane = dirname(st).split(sep).pop()!
      for (const cand of [wt, join(dirname(wt), reviewWorktreeName(lane))]) {
        const c = resolvePath(cand, cwd)
        if (want.some((w) => w === c || w.startsWith(c + sep))) {
          const run = runDir.split(sep).pop()!
          return `### STOP: run ${run} is stopping. Update your worklog, push nothing more, and return status stopped.`
        }
      }
    }
  }
  return ''
}

/** Prints the banner and exits 3, or prints nothing and exits 0. */
export async function cmdStopcheck(a: Args, ctx: Ctx): Promise<number> {
  if (ctx.config.state === null) throw new CliError(STATE_REQUIRED)
  const paths = a.paths as string[]
  const banner = stopBanner(ctx.config.state, paths.length ? paths : [ctx.cwd], ctx.cwd)
  if (!banner) return 0
  ctx.io.stdout(`${banner}\n`)
  return 3
}
