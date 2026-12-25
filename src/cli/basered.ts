// A red base branch. The ci gate looks up a failed check on the base branch's latest finished run
// and records what is red in <run>/base-red.json: lw claim then grants no new lane but a base fix,
// lw watch and lw status report it, and the lanes that fail only on those checks keep their merge
// requests open. Whoever looks next (lw claim, the merger's lw take) and finds the base green puts
// those requests back to be served and removes the file.
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ID_RE, fullmatch } from '../shared/names.ts'
import { answerPath, reqDir } from './brokers.ts'
import { ciPollSecs } from './config.ts'
import { exists, readJson, writeAtomic } from './fsx.ts'
import { launchedFile, planLanes, runPlan } from './plan.ts'
import { SATISFIED } from '../shared/status.ts'
import { runBase } from './git.ts'
import { checkSummary, ghApi, ghRepo, isGhFailure } from './github.ts'
import { runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, isObj } from './mailbox.ts'
import { pyEq, pyJson, pyStr, pyTruthy } from './pycompat.ts'
import { LockBudget, nowSecs } from './wait.ts'

/** How many base commits are searched for a check's latest finished run. */
const BASE_COMMITS = 10
/** Conclusions that say nothing about the base: an older run is asked instead. */
const NO_VERDICT = new Set(['cancelled', 'skipped', 'stale'])

export interface BaseRed {
  /** When this red spell was first seen (epoch seconds): lw watch reports each spell once. */
  since: number
  base: string
  /** The newest base commit seen failing. */
  sha: string
  checks: string[]
  /** Lanes whose merge request waits for a green base. */
  waiting: string[]
  checked_at: number
}

export interface BaseChecks {
  /** Check name -> the commit of its latest finished run, which failed. */
  red: Map<string, string>
  /** Checks with no finished run in the commits searched, but one still going. */
  unfinished: Set<string>
}

const file = (ctx: Ctx, run: unknown) => join(runDir(ctx, run), 'base-red.json')
const locked = <T>(ctx: Ctx, run: unknown, fn: () => T): Promise<T> => new LockBudget().with(join(runDir(ctx, run), 'base-red.lock'), fn)

export function readBaseRed(ctx: Ctx, run: unknown): BaseRed | null {
  const s = readJson(file(ctx, run), null)
  return isObj(s) && Array.isArray(s.checks) && Array.isArray(s.waiting) ? s as unknown as BaseRed : null
}

/**
 * Whether the review agent waiting on this merge request is to be told its lane is held: the lane
 * waits for a green base and the plan's base fix can still be claimed, so it may need the
 * lane's worker slot. True once per request: the agent that takes over waits on.
 */
export function tellHeld(ctx: Ctx, run: unknown, rid: string, from: unknown): boolean {
  const [lane, role] = String(from).split('/')
  if (role !== 'review' || !readBaseRed(ctx, run)?.waiting.includes(lane!)) return false
  const told = join(runDir(ctx, run), 'held-told', rid)
  if (exists(told)) return false
  const state = (slug: unknown) => asObj(readJson(join(runDir(ctx, run), 'lanes', String(slug), 'state.json'), {}))
  // lw claim grants a lane once per epoch: a claim of the held lane's epoch, running or ended, rules
  // the fix out; an older one was left by an earlier launch.
  const { epoch, worker } = asObj(state(lane).claim)
  // A worker launched before the plan had a base fix lane has review agents that do not know held.
  if (pyTruthy(worker) && asObj(readJson(launchedFile(ctx, run, epoch, worker), {})).base_fix === false) return false
  const startable = planLanes(runPlan(ctx, run)).map(asObj).some((l) => {
    if (l.fixesBase !== true) return false
    const st = state(l.slug)
    return !(isObj(st.claim) && pyEq(st.claim.epoch, epoch)) && !SATISFIED.has(st.status as string)
  })
  if (!startable) return false
  mkdirSync(join(runDir(ctx, run), 'held-told'), { recursive: true })
  writeAtomic(told, '')
  return true
}

/** The latest finished result of each named check on the base branch. */
export function baseChecks(ctx: Ctx, base: string, names: readonly string[]): BaseChecks {
  const commits = ghApi(ctx, `repos/${ghRepo(ctx)}/commits?sha=${base}&per_page=${BASE_COMMITS}`)
  const red = new Map<string, string>()
  const unfinished = new Set<string>()
  let open = [...names]
  for (const c of Array.isArray(commits) ? commits.map(asObj) : []) {
    if (!open.length) break
    const sha = pyStr(c.sha)
    const s = checkSummary(ctx, sha)
    open = open.filter((n) => {
      if (s.pending.includes(n)) unfinished.add(n)
      const failed = s.failed.find((f) => f.name === n)
      if (failed && !NO_VERDICT.has(String(failed.conclusion))) red.set(n, sha)
      else if (!s.passed.includes(n) || s.skipped.includes(n)) return true
      unfinished.delete(n)
      return false
    })
  }
  return { red, unfinished }
}

/**
 * Record what the ci gate of a lane found: the checks red on the base, and whether the lane waits
 * for them (every check it failed is one of them).
 */
export async function noteBaseRed(ctx: Ctx, run: unknown, lane: string, found: ReadonlyMap<string, string>, waits: boolean): Promise<void> {
  if (!found.size && !readBaseRed(ctx, run)) return
  await locked(ctx, run, () => {
    const cur = readBaseRed(ctx, run)
    const others = (cur?.waiting ?? []).filter((l) => l !== lane)
    if (!cur && !found.size) return
    const now = nowSecs()
    writeAtomic(file(ctx, run), pyJson({
      since: cur?.since ?? now,
      base: cur?.base ?? pyStr(runBase(ctx, run)),
      sha: [...found.values()][0] ?? cur!.sha,
      checks: [...new Set([...(cur?.checks ?? []), ...found.keys()])].sort(),
      waiting: waits ? [...others, lane].sort() : others,
      checked_at: found.size ? now : cur!.checked_at,
    }))
  })
}

/** Move the waiting lanes' unanswered merge requests back to requests/new/. */
function serveAgain(ctx: Ctx, run: unknown, lanes: readonly string[]): void {
  const taken = reqDir(ctx, run, 'taken')
  for (const name of readdirSync(taken).filter((x) => x.endsWith('.json'))) {
    const id = name.slice(0, -5)
    const ev = asObj(readJson(join(taken, name), null))
    if (!fullmatch(ID_RE, id) || ev.type !== 'merge' || !lanes.includes(String(ev.from).split('/')[0]!)) continue
    if (!exists(answerPath(ctx, run, id))) renameSync(join(taken, name), join(reqDir(ctx, run, 'new'), name))
  }
}

/**
 * The run's red base, looked up again when the last look is older than a CI poll. Green: the waiting
 * requests are queued again and null is returned. A gh failure keeps what was known.
 */
export async function refreshBaseRed(ctx: Ctx, run: unknown): Promise<BaseRed | null> {
  const seen = readBaseRed(ctx, run)
  if (!seen || nowSecs() - seen.checked_at < ciPollSecs(ctx.env)) return seen
  let now: BaseChecks
  try {
    now = baseChecks(ctx, seen.base, seen.checks)
  } catch (e) {
    if (!isGhFailure(e)) throw e
    return seen
  }
  return locked(ctx, run, () => {
    const cur = readBaseRed(ctx, run)
    if (!cur) return null
    // A check recorded since the look above stays.
    const checks = cur.checks.filter((c) => !seen.checks.includes(c) || now.red.has(c) || now.unfinished.has(c))
    if (!checks.length) {
      serveAgain(ctx, run, cur.waiting)
      rmSync(file(ctx, run), { force: true })
      return null
    }
    const next: BaseRed = { ...cur, checks, sha: [...now.red.values()][0] ?? cur.sha, checked_at: nowSecs() }
    writeAtomic(file(ctx, run), pyJson(next))
    return next
  })
}
