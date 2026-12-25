// `lw plan add`: lanes added to a dependency-graph run that is running (#168), and what lw status and
// lw watch say about the added lanes no worker has claimed yet.
import { join } from 'node:path'
import { NAME_RE, fullmatch } from '../shared/names.ts'
import { FINISHED, SATISFIED } from '../shared/status.ts'
import { refuseNewWork } from './adopt.ts'
import type { Args } from './args.ts'
import { readBaseRed } from './basered.ts'
import { exists, listSorted, readJson, writeAtomic } from './fsx.ts'
import { check, laneDir, out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, allStates, unclaimed } from './mailbox.ts'
import { addedFile, addedLanes, conflict, otherRunLanes, planLanes, readPlan, runPlan, validate, withTouched } from './plan.ts'
import { pyGet, pyJson, pyTruthy } from './pycompat.ts'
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
  const { waiting, relaunch } = unstarted ?? {}
  out(ctx, { ok: true, added: lanes.map((l) => asObj(l).slug), ...(waiting ? { waiting } : {}), ...(relaunch ? { relaunch } : {}) })
  return 0
}

/**
 * The workers of the run's latest launch, when every one of them has finished; null while one runs,
 * or when no worker has started yet. A worker records itself at its start (lw release-worker) and
 * at its end (lw finish-track). The latest launch is the one a worker started in last: an epoch is
 * any name, so its spelling gives no order.
 */
function finishedWorkers(ctx: Ctx, run: unknown): string[] | null {
  const launched = join(runDir(ctx, run), 'launched')
  const epochs = listSorted(launched).filter((e) => fullmatch(NAME_RE, e))
  if (!epochs.length) return null
  const workersOf = (e: string) => listSorted(join(launched, e)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length))
  const started = new Map(epochs.map((e) => [e, Math.max(0, ...workersOf(e).map((w) => Number(asObj(readJson(join(launched, e, `${w}.json`), {})).started) || 0))]))
  // A marker without a start time (an older plugin's) counts as oldest; those go by number.
  const epoch = epochs.sort((x, y) => started.get(x)! - started.get(y)! || (Number(x) || 0) - (Number(y) || 0)).at(-1)!
  const workers = workersOf(epoch)
  const done = (w: string) => exists(join(runDir(ctx, run), 'tracks', epoch, `${check(w, NAME_RE, 'worker')}.finished`))
  return workers.length && workers.every(done) ? workers : null
}

/**
 * What keeps a new launch from claiming a lane: a dep that waits for its owner or never lands, or
 * an overlap with the unlanded PR of a lane no launch runs again (both transitive, naming the root
 * cause); null when nothing does. Running lanes (of this run or another) and a red base are left
 * out: a worker waits for those. While the base is red (`waitingForBase`: the lanes that wait for it),
 * its fix does not wait on them, as in a claim.
 */
function launchBlockers(lanes: Obj[], stateOf: ReadonlyMap<string, Obj>, others: ReturnType<typeof otherRunLanes>, waitingForBase: readonly string[] | null): (slug: string) => string | null {
  const by = new Map(lanes.map((l) => [String(l.slug), l]))
  const state = (s: string) => stateOf.get(s) ?? {}
  const status = (s: string) => (pyTruthy(state(s).status) ? String(state(s).status) : '')
  const holds = (s: string) => !SATISFIED.has(status(s)) && (pyTruthy(state(s).pr) || pyTruthy(state(s).head))
  // The claim order, which says which of two holders goes first.
  const order = new Map([...lanes].sort((x, y) => Number(y.urgent === true) - Number(x.urgent === true)).map((l, i) => [String(l.slug), i]))
  const span = (s: string) => withTouched(by.get(s)!, state(s))
  const memo = new Map<string, string | null>()
  // Why no launch ever runs s again, or why it cannot claim it now; null when it can.
  const stuck = (s: string): string | null =>
    FINISHED.has(status(s)) && status(s) !== 'skipped' ? `${s} is ${status(s)}` : why(s)
  const why = (s: string): string | null => {
    const known = memo.get(s)
    if (known !== undefined) return known
    memo.set(s, null) // a cycle among holders blocks nothing
    let res: string | null = null
    for (const d of pyGet(by.get(s) ?? {}, 'deps', []) as string[]) {
      if (SATISFIED.has(status(d))) continue
      res = stuck(d)
      if (res) break
    }
    const fixes = by.get(s)?.fixesBase === true
    const passes = (name: string) => fixes && !!waitingForBase?.includes(name)
    for (const h of res ? [] : by.keys()) {
      if (h === s || passes(h) || !holds(h) || (holds(s) && order.get(s)! < order.get(h)!) || !conflict(span(s), span(h))) continue
      const cause = stuck(h)
      if (!cause) continue
      res = `${cause}, and ${h} holds an unlanded PR that overlaps ${s}`
      break
    }
    // As a claim does: it waits for a running lane of another run, not for an open PR of one.
    const overlapping = res || holds(s) ? [] : others.filter((o) => !(fixes && o.waitsForBase) && !passes(o.name) && conflict(span(s), o.span))
    if (overlapping.length && !overlapping.some((o) => o.running)) res = `${overlapping[0]!.name} holds an unlanded PR that overlaps ${s}`
    memo.set(s, res)
    return res
  }
  return why
}

export interface Unclaimed { lanes: string[], waiting?: Obj, relaunch?: Obj }

/**
 * The added lanes no worker has claimed. Once no worker is left to claim them: `relaunch` when a
 * new launch could claim at least one, and `waiting` with what keeps each of the others from it.
 * null when there are none.
 */
export function addedUnclaimed(ctx: Ctx, run: unknown, states: ReadonlyArray<[string, Obj]> = allStates(ctx, run)): Unclaimed | null {
  const added = new Set(addedLanes(ctx, run))
  if (!added.size) return null
  const stateOf = new Map(states)
  const planned = planLanes(runPlan(ctx, run)).map(asObj)
  const lanes = planned.map((l) => String(l.slug)).filter((s) => added.has(s) && unclaimed(stateOf.get(s) ?? {}))
  if (!lanes.length) return null
  const workers = finishedWorkers(ctx, run)
  if (!workers) return { lanes }
  const blockedBy = launchBlockers(planned, stateOf, otherRunLanes(ctx, run), readBaseRed(ctx, run)?.waiting ?? null)
  const waiting = Object.fromEntries(lanes.flatMap((s) => {
    const why = blockedBy(s)
    return why ? [[s, why]] : []
  }))
  const res: Unclaimed = { lanes, ...(Object.keys(waiting).length ? { waiting } : {}) }
  // Nothing a launch could claim: following `relaunch` would only start workers that finish at once.
  if (Object.keys(waiting).length === lanes.length) return res
  const epoch = nextEpoch(usedEpochs(ctx, run))
  // A stopped or drained run claims nothing until its marker is cleared.
  const marked = stopRequested(ctx, run) || exists(join(runDir(ctx, run), 'DRAIN'))
  const resume = marked ? `the run is stopped or draining: run \`lw resume --run ${String(run)}\` first, then ` : ''
  res.relaunch = {
    epoch,
    workers,
    note: `every worker has finished: ${resume}run \`lw engine --run ${String(run)} --epoch ${epoch} --workers ${workers.join(',')} --out <file>\` and start the Workflows it prints, in order`,
  }
  return res
}
