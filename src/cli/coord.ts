// Run coordination: the cross-track lock (`lw lock`), the wave barrier, finished tracks, pause,
// stop and resume, and `lw stopcheck`, which lets tools an agent runs anyway carry a run's stop
// signal, so no agent spends a turn of its own checking for it.
import { mkdirSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { NAME_RE, reviewWorktreeName } from '../shared/names.ts'
import { FINISHED, SATISFIED } from '../shared/status.ts'
import { markAdopted } from './adopt.ts'
import type { Args } from './args.ts'
import { exists, globSorted, readJson, resolvePath, touch, touchAlive, writeAtomic } from './fsx.ts'
import { check, out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { stopRunJobs } from './jobstop.ts'
import { CliError } from './errors.ts'
import { STATE_REQUIRED } from './config.ts'
import { allStates, isObj, statusLines } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { planLanes, runPlan } from './plan.ts'
import { pyEq, pyJson, pyTruthy } from './pycompat.ts'
import { LockBudget, nowSecs, poll, waitSecs } from './wait.ts'

/** <run>/tracks/<epoch>, created: the barrier's and the finished tracks' markers. */
export function trackDir(ctx: Ctx, run: unknown, epoch: unknown): string {
  const d = join(runDir(ctx, run), 'tracks', check(epoch, NAME_RE, 'epoch'))
  mkdirSync(d, { recursive: true })
  return d
}

export function tracksFinished(ctx: Ctx, run: unknown, epoch: unknown, tracks: readonly string[]): boolean {
  return tracks.every((t) => exists(join(trackDir(ctx, run, epoch), `${check(t, NAME_RE, 'track')}.finished`)))
}

/**
 * The skipped lanes of a dependency-graph run that a worker's next claim starts again: every dep
 * has landed, is not finished yet, or is such a lane itself (plan.ts's claim: a skipped lane runs
 * once no dep of it is dead). Empty for a wave plan, whose skipped lanes wait for a new epoch.
 */
export function recoverableLanes(ctx: Ctx, run: unknown, stateOf: ReadonlyMap<string, Obj> = new Map(allStates(ctx, run))): string[] {
  const plan = runPlan(ctx, run)
  if (!Object.hasOwn(plan, 'lanes')) return []
  const deps = new Map(planLanes(plan).filter(isObj).map((l) => [String(l.slug), Array.isArray(l.deps) ? l.deps.map(String) : []]))
  const status = (s: string) => String(stateOf.get(s)?.status ?? '')
  const memo = new Map<string, boolean>()
  const recoverable = (s: string): boolean => {
    let v = memo.get(s)
    if (v === undefined) {
      memo.set(s, false) // a cycle (refused by lw validate) recovers nothing
      v = status(s) === 'skipped' && (deps.get(s) ?? []).every((d) => SATISFIED.has(status(d)) || !FINISHED.has(status(d)) || recoverable(d))
      memo.set(s, v)
    }
    return v
  }
  return [...deps.keys()].filter(recoverable)
}

/**
 * Every planned lane is finished (stopped lanes are not: a relaunch resumes them); false without a
 * plan. `lw watch` reports it as `ended`, and the brokers' take ends on it.
 */
export function runEnded(ctx: Ctx, run: unknown, stateOf: ReadonlyMap<string, Obj> = new Map(allStates(ctx, run))): boolean {
  const slugs = planLanes(runPlan(ctx, run)).filter(isObj).map((l) => String(l.slug))
  return slugs.length > 0 && slugs.every((s) => FINISHED.has(stateOf.get(s)?.status as string))
}

/**
 * `lw lock acquire|release`: a named run lock (the merge lock) held across calls by an owner. The
 * owner and the time it took the lock live in locks/<name>.json, read and written under the
 * short-lived inter-process lock locks/.<name>.lock; a holder older than --stale-min minutes is
 * stolen. The three inter-process acquisitions are sequential, never nested.
 */
export async function cmdLock(a: Args, ctx: Ctx): Promise<void> {
  const name = check(a.name, NAME_RE, 'lock name')
  const budget = new LockBudget(a.wait as number)
  const ld = join(runDir(ctx, a.run), 'locks')
  mkdirSync(ld, { recursive: true })
  const ownerFile = join(ld, `${name}.json`)
  const lockFile = join(ld, `.${name}.lock`)
  let cur = await budget.with(lockFile, () => readJson(ownerFile, null))
  if (a.action === 'release') {
    await budget.with(lockFile, () => {
      cur = readJson(ownerFile, null)
      if (isObj(cur) && pyTruthy(cur) && (pyEq(cur.owner, a.owner) || a.force)) {
        unlinkSync(ownerFile)
        out(ctx, { released: true })
      } else {
        out(ctx, { released: false, holder: cur })
      }
    })
    return
  }
  const deadline = nowSecs() + waitSecs(a.wait)
  for (;;) {
    const got = await budget.with(lockFile, () => {
      cur = readJson(ownerFile, null)
      const held = isObj(cur) && pyTruthy(cur) ? cur : null
      const stale = held !== null && nowSecs() - (held.ts as number) >= (a.stale_min as number) * 60
      if (!held || stale || pyEq(held.owner, a.owner)) {
        writeAtomic(ownerFile, pyJson({ owner: a.owner, ts: nowSecs() }))
        out(ctx, { acquired: true, stole_from: stale && !pyEq(held!.owner, a.owner) ? held!.owner : null })
        return true
      }
      return false
    })
    if (got) return
    if (nowSecs() >= deadline) {
      out(ctx, { acquired: false, holder: cur })
      return
    }
    await poll(ctx.env)
  }
}

export async function cmdBarrier(a: Args, ctx: Ctx): Promise<void> {
  const tracks = String(a.tracks).split(',').filter((t) => t).map((t) => check(t, NAME_RE, 'track'))
  check(a.track, NAME_RE, 'track')
  check(a.wave, NAME_RE, 'wave')
  const td = trackDir(ctx, a.run, a.epoch)
  const done = (t: unknown) => join(td, `${t as string}.wave-${a.wave as string}.done`)
  touch(done(a.track))
  const deadline = nowSecs() + waitSecs(a.wait)
  for (;;) {
    if (tracks.every((t) => exists(done(t)))) {
      out(ctx, { passed: true, lines: statusLines(allStates(ctx, a.run)) })
      return
    }
    if (stopRequested(ctx, a.run)) {
      out(ctx, { passed: false, stop: true })
      return
    }
    if (nowSecs() >= deadline) {
      out(ctx, { passed: false, waiting_for: tracks.filter((t) => !exists(done(t))) })
      return
    }
    await poll(ctx.env)
  }
}

export async function cmdFinishTrack(a: Args, ctx: Ctx): Promise<void> {
  touch(join(trackDir(ctx, a.run, a.epoch), `${check(a.track, NAME_RE, 'track')}.finished`))
  out(ctx, { finished: a.track })
}

/** Sleep --secs, keeping a broker's alive marker fresh before and after (with --run and --broker). */
export async function cmdPause(a: Args, ctx: Ctx): Promise<void> {
  const keepAlive = () => {
    if (pyTruthy(a.run) && pyTruthy(a.broker)) touchAlive(join(runDir(ctx, a.run), `broker-${a.broker as string}.alive`))
  }
  keepAlive()
  await sleep(waitSecs(a.secs) * 1000)
  keepAlive()
  out(ctx, { paused: waitSecs(a.secs) })
}

/**
 * Before relaunching a stopped or drained run: clear its STOP and DRAIN markers. It also adopts the
 * run: a run the Python CLI started takes new work again once its workflows have stopped.
 */
export async function cmdResume(a: Args, ctx: Ctx): Promise<void> {
  out(ctx, { resumed: true, cleared: clearStop(ctx, a.run) })
}

/** Adopt the run and remove its STOP and DRAIN markers; the names removed (shared by resume and recover). */
export function clearStop(ctx: Ctx, run: unknown): string[] {
  markAdopted(runDir(ctx, run))
  const cleared: string[] = []
  for (const name of ['STOP', 'DRAIN']) {
    const f = join(runDir(ctx, run), name)
    if (exists(f)) {
      rmSync(f, { force: true })
      cleared.push(name)
    }
  }
  return cleared
}

export async function cmdStop(a: Args, ctx: Ctx): Promise<void> {
  if (a.drain) {
    touch(join(runDir(ctx, a.run), 'DRAIN'))
    out(ctx, { drain: true })
    return
  }
  touch(join(runDir(ctx, a.run), 'STOP'))
  // A job nobody waits on would run on: end every one (`job start` refuses from here on).
  await stopRunJobs(ctx, a.run)
  out(ctx, { stop: true })
}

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
