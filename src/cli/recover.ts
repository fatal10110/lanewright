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
function usedEpochs(ctx: Ctx, run: unknown): string[] {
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

export async function cmdRecover(a: Args, ctx: Ctx): Promise<void> {
  const run = a.run
  const plan = runPlan(ctx, run)
  const graph = Object.hasOwn(plan, 'lanes')
  const alive = { merge: brokerAlive(ctx, run, 'merge'), helper: brokerAlive(ctx, run, 'helper') }
  if ((alive.merge || alive.helper) && !a.force) {
    const which = (['merge', 'helper'] as const).filter((b) => alive[b]).join(', ')
    throw new CliError(`recover: the ${which} broker of run ${String(run)} touched its alive marker in the last hour, so its Workflow may still run; wait for it to end, or pass --force. If your session reported these workflows as stopped (a restart), pass --force`)
  }
  let workers: string[] = []
  let tracks: string[] = []
  if (graph) {
    workers = pyTruthy(a.workers) ? String(a.workers).split(',').filter((w) => w).map((w) => check(w, NAME_RE, 'worker')) : claimWorkers(ctx, run)
    if (!workers.length) throw new CliError('recover: no worker claimed a lane in this run; pass --workers w1,w2')
  } else {
    tracks = (Array.isArray(plan.tracks) ? plan.tracks : []).map(String)
    if (!tracks.length) throw new CliError(`recover: run ${String(run)} has no plan.json with lanes or tracks`)
  }
  const epoch = pyTruthy(a.epoch) ? check(a.epoch, NAME_RE, 'epoch') : nextEpoch(usedEpochs(ctx, run))
  const cleared = clearStop(ctx, run)
  const base = { run, epoch }
  const invocations: Record<string, unknown>[] = [{ role: 'merger', probe: true, args: { ...base, role: 'merger', probe: true, ...(graph ? { workers } : {}) } }]
  if (graph) for (const w of workers) invocations.push({ role: 'worker', probe: false, args: { ...base, role: 'worker', worker: w, workers, probe: false } })
  else for (const t of tracks) invocations.push({ role: 'track', probe: false, args: { ...base, role: 'track', track: t, probe: false } })
  out(ctx, {
    recovered: true,
    epoch,
    cleared,
    alive,
    commands: ctx.config.recoverCommands,
    plan_file: join(runDir(ctx, run), 'plan.json'),
    profile_file: join(ctx.config.state as string, 'profile.json'),
    note: 'Run commands first, then start the Workflows in order with scriptPath, each args plus plan (the JSON in plan_file) and profile (the JSON in profile_file); probe true only for the first (SKILL.md Step 3)',
    invocations,
  })
}
