// `lw plan add`: lanes added to a dependency-graph run that is running (#168), and what lw status and
// lw watch say about the added lanes no worker has claimed yet.
import { join } from 'node:path'
import { NAME_RE, fullmatch } from '../shared/names.ts'
import { refuseNewWork } from './adopt.ts'
import type { Args } from './args.ts'
import { exists, listSorted, readJson, writeAtomic } from './fsx.ts'
import { check, laneDir, out, runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, allStates, unclaimed } from './mailbox.ts'
import { addedFile, addedLanes, planLanes, readPlan, runPlan, validate } from './plan.ts'
import { pyJson } from './pycompat.ts'
import { nextEpoch, usedEpochs } from './recover.ts'
import { LockBudget } from './wait.ts'

type Obj = Record<string, unknown>

/** The lanes of the input file: a list, or {"lanes": [...]}; null for any other shape. */
function inputLanes(input: unknown): unknown[] | null {
  const lanes = Array.isArray(input) ? input : asObj(input).lanes
  return Array.isArray(lanes) && lanes.length ? lanes : null
}

export async function cmdPlan(a: Args, ctx: Ctx): Promise<number> {
  const run = a.run
  refuseNewWork(ctx, run)
  const lanes = inputLanes(readPlan(a.file as string, ctx.cwd))
  const refuse = (errors: string[]) => {
    out(ctx, { ok: false, errors })
    return 1
  }
  if (!lanes) return refuse([`${String(a.file)} must hold a non-empty list of lanes, or {"lanes": [...]}`])
  const planFile = join(runDir(ctx, run), 'plan.json')
  // Under the claim lock: a claim sees the plan before or after the addition, and two additions
  // never overwrite each other.
  const errors = await new LockBudget().with(join(runDir(ctx, run), '.claim.lock'), () => {
    const plan = runPlan(ctx, run)
    if (!Object.hasOwn(plan, 'lanes')) {
      return [`${planFile} is not a dependency-graph plan (it needs lanes): lanes cannot be added to a waves plan or to a run without a plan`]
    }
    const combined = { ...plan, lanes: [...planLanes(plan), ...lanes] }
    const errs = validate(combined, ctx.config)
    if (errs.length) return errs
    const slugs = lanes.map((l) => String(asObj(l).slug))
    // A lane the plan no longer lists may still have its state (and branch and PR) in this run.
    const used = slugs.filter((s) => !unclaimed(asObj(readJson(join(laneDir(ctx, run, s), 'state.json'), {}))))
    if (used.length) return used.map((s) => `${s}: this run already has a lane state under that slug`)
    // added.json first: a plan that holds the lanes must never read as an edit of the engine copy.
    writeAtomic(addedFile(ctx, run), pyJson({ lanes: [...addedLanes(ctx, run), ...slugs] }))
    writeAtomic(planFile, pyJson(combined, 1))
    return []
  })
  if (errors.length) return refuse(errors)
  const unstarted = addedUnclaimed(ctx, run)
  out(ctx, { ok: true, added: lanes.map((l) => asObj(l).slug), ...(unstarted?.relaunch ? { relaunch: unstarted.relaunch } : {}) })
  return 0
}

/**
 * The workers of the run's latest launch, when every one of them has finished; null while one runs,
 * or when no worker has started yet. A worker records itself at its start (lw release-worker) and
 * at its end (lw finish-track).
 */
function finishedWorkers(ctx: Ctx, run: unknown): string[] | null {
  const launched = join(runDir(ctx, run), 'launched')
  const epochs = listSorted(launched).filter((e) => fullmatch(NAME_RE, e))
  if (!epochs.length) return null
  // Numeric epochs are compared as numbers (10 is after 9); any other name keeps its name order.
  const epoch = epochs.sort((x, y) => (Number(x) || 0) - (Number(y) || 0)).at(-1)!
  const workers = listSorted(join(launched, epoch)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length))
  const done = (w: string) => exists(join(runDir(ctx, run), 'tracks', epoch, `${check(w, NAME_RE, 'worker')}.finished`))
  return workers.length && workers.every(done) ? workers : null
}

export interface Unclaimed { lanes: string[], relaunch?: Obj }

/**
 * The added lanes no worker has claimed; with `relaunch` when no worker is left to claim them.
 * null when there are none.
 */
export function addedUnclaimed(ctx: Ctx, run: unknown, states: ReadonlyArray<[string, Obj]> = allStates(ctx, run)): Unclaimed | null {
  const added = new Set(addedLanes(ctx, run))
  if (!added.size) return null
  const stateOf = new Map(states)
  const lanes = planLanes(runPlan(ctx, run)).map((l) => String(asObj(l).slug))
    .filter((s) => added.has(s) && unclaimed(stateOf.get(s) ?? {}))
  if (!lanes.length) return null
  const workers = finishedWorkers(ctx, run)
  if (!workers) return { lanes }
  const epoch = nextEpoch(usedEpochs(ctx, run))
  return {
    lanes,
    relaunch: {
      epoch,
      workers,
      note: `every worker has finished: run \`lw engine --run ${String(run)} --epoch ${epoch} --workers ${workers.join(',')} --out <file>\` and start the Workflows it prints, in order`,
    },
  }
}
