// `lw recover`: after a run's workflows died, get it ready to relaunch. The CLI cannot start
// Workflows, so it checks that the brokers are gone, clears the stop, picks the next epoch and
// prints the Workflow launches (and the profile's recoverCommands) for the main session to run.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { NAME_RE, fullmatch } from '../shared/names.ts'
import type { Args } from './args.ts'
import { brokerAlive } from './brokers.ts'
import { clearStop } from './coord.ts'
import { CliError } from './errors.ts'
import { exists } from './fsx.ts'
import { check, out, runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { allStates, asObj } from './mailbox.ts'
import { runPlan } from './plan.ts'
import { pyTruthy } from './pycompat.ts'

/** The epochs the run used: the claims' and the track directories'. */
export function usedEpochs(ctx: Ctx, run: unknown): string[] {
  const seen = new Set<string>()
  for (const [, st] of allStates(ctx, run)) {
    const e = asObj(st.claim).epoch
    if (typeof e === 'string' || typeof e === 'number') seen.add(String(e))
  }
  const tracks = join(runDir(ctx, run), 'tracks')
  if (exists(tracks)) for (const d of readdirSync(tracks)) seen.add(d)
  return [...seen]
}

export function nextEpoch(used: readonly string[]): string {
  const nums = used.filter((e) => /^\d+$/.test(e)).map(Number)
  return String((nums.length ? Math.max(...nums) : 0) + 1)
}

function claimWorkers(ctx: Ctx, run: unknown): string[] {
  const seen = new Set<string>()
  for (const [, st] of allStates(ctx, run)) {
    const w = asObj(st.claim).worker
    if (typeof w === 'string' && fullmatch(NAME_RE, w)) seen.add(w)
  }
  return [...seen].sort()
}

export interface Names { graph: boolean, workers: string[], tracks: string[] }

/** Whom a launch starts: a graph plan's workers (`--workers`, else those who claimed), else the plan's tracks. */
export function launchNames(ctx: Ctx, run: unknown, asked: unknown, plan: Record<string, unknown>, cmd: string): Names {
  const graph = Object.hasOwn(plan, 'lanes')
  if (graph) {
    const workers = pyTruthy(asked) ? String(asked).split(',').filter((w) => w).map((w) => check(w, NAME_RE, 'worker')) : claimWorkers(ctx, run)
    if (!workers.length) throw new CliError(`${cmd}: no worker claimed a lane in this run; pass --workers w1,w2`)
    return { graph, workers, tracks: [] }
  }
  const tracks = (Array.isArray(plan.tracks) ? plan.tracks : []).map(String)
  if (!tracks.length) throw new CliError(`${cmd}: run ${String(run)} has no plan.json with lanes or tracks`)
  return { graph, workers: [], tracks }
}

export function launchEpoch(ctx: Ctx, run: unknown, asked: unknown): string {
  return pyTruthy(asked) ? check(asked, NAME_RE, 'epoch') : nextEpoch(usedEpochs(ctx, run))
}

/** The Workflow launches of one epoch, the merger first and alone with the probes. */
export function launches(run: unknown, epoch: string, { graph, workers, tracks }: Names): Record<string, unknown>[] {
  const base = { run, epoch }
  const res: Record<string, unknown>[] = [{ role: 'merger', probe: true, args: { ...base, role: 'merger', probe: true, ...(graph ? { workers } : {}) } }]
  if (graph) for (const w of workers) res.push({ role: 'worker', probe: false, args: { ...base, role: 'worker', worker: w, workers, probe: false } })
  else for (const t of tracks) res.push({ role: 'track', probe: false, args: { ...base, role: 'track', track: t, probe: false } })
  return res
}

export async function cmdRecover(a: Args, ctx: Ctx): Promise<void> {
  const run = a.run
  const plan = runPlan(ctx, run)
  const alive = { merge: brokerAlive(ctx, run, 'merge'), helper: brokerAlive(ctx, run, 'helper') }
  if ((alive.merge || alive.helper) && !a.force) {
    const which = (['merge', 'helper'] as const).filter((b) => alive[b]).join(', ')
    throw new CliError(`recover: the ${which} broker of run ${String(run)} touched its alive marker in the last hour, so its Workflow may still run; wait for it to end, or pass --force. If your session reported these workflows as stopped (a restart), pass --force`)
  }
  const names = launchNames(ctx, run, a.workers, plan, 'recover')
  const epoch = launchEpoch(ctx, run, a.epoch)
  const cleared = clearStop(ctx, run)
  const invocations = launches(run, epoch, names)
  out(ctx, {
    recovered: true,
    epoch,
    cleared,
    alive,
    commands: ctx.config.recoverCommands,
    plan_file: join(runDir(ctx, run), 'plan.json'),
    profile_file: join(ctx.config.state as string, 'profile.json'),
    note: `Run commands first, then \`lw engine --run ${String(run)} --epoch ${epoch}${names.graph ? ` --workers ${names.workers.join(',')}` : ''} --out <file>\` and start the Workflows it prints, in order (SKILL.md Step 3)`,
    invocations,
  })
}
