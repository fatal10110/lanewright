// git and the lane worktrees (the old Python CLI: git, run_setup, cmd_worktree, clean_update, cmd_head_check,
// cmd_ensure_base, cmd_local_merge): every git call has a 600 s timeout, and a timeout is a plain
// error (exit 1), never a stack trace.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BRANCH_RE, SLUG_RE, fullmatch, laneBranch, normalizeGates, reviewWorktreeName, laneWorktreeName, gateWorktreeName } from '../shared/names.ts'
import type { GateSpec } from '../shared/names.ts'
import { FINISHED } from '../shared/status.ts'
import { refuseNewWork } from './adopt.ts'
import type { Args } from './args.ts'
import { setupTimeoutSecs } from './config.ts'
import { CliError } from './errors.ts'
import { exists, readJson, writeAtomic } from './fsx.ts'
import { stopLaneGates } from './gatestop.ts'
import { stopLaneJobs } from './jobstop.ts'
import { dig, ghApi, ghRepo, isGhFailure } from './github.ts'
import { check, laneDir, out, runDir, scratchDir } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, isObj, updateState } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { outsideTouches, planLanes, runPlan } from './plan.ts'
import { awaitExit, pidAlive, procStarted, spawnDetached } from './proc.ts'
import { pyJson, pySplit, pyStrip, pyTruthy } from './pycompat.ts'
import { LockBudget, nowSecs } from './wait.ts'

const GIT_TIMEOUT_MS = 600_000

export interface Run {
  code: number
  stdout: string
  stderr: string
}

/** Run git; with check (the default) a non-zero exit is an error naming the command. */
export function git(args: readonly unknown[], opts: { check?: boolean } = {}): Run {
  const argv = args.map(String)
  const r = spawnSync('git', argv, { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const what = `git ${argv.join(' ')}`
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT') throw new CliError(`${what}: timed out after ${GIT_TIMEOUT_MS / 1000} s`)
    throw new CliError(`${what}: ${r.error.message}`)
  }
  const res = { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  if ((opts.check ?? true) && res.code !== 0) throw new CliError(`${what}: ${pyStrip(res.stderr || res.stdout).slice(-400)}`)
  return res
}

/** The run plan's base, else the profile's. */
export function runBase(ctx: Ctx, run: unknown): unknown {
  const b = runPlan(ctx, run).base
  return pyTruthy(b) ? b : ctx.config.base
}

export function runMode(ctx: Ctx, run: unknown): unknown {
  const m = runPlan(ctx, run).integrate
  return pyTruthy(m) ? m : ctx.config.integrate
}

/** The gates of a run: the profile's, else the default for the run's mode (CI; none when local). */
export function runGates(ctx: Ctx, run: unknown): GateSpec[] {
  return normalizeGates(ctx.config.gatesRaw, runMode(ctx, run))
}

export const isLocal = (ctx: Ctx, run: unknown): boolean => runMode(ctx, run) === 'local'

export function laneState(ctx: Ctx, run: unknown, lane: unknown): Obj {
  return asObj(readJson(join(laneDir(ctx, run, lane), 'state.json'), {}))
}

/** The lane's branch: its state's, else the profile's template. */
export function branchOf(ctx: Ctx, run: unknown, lane: string): string {
  const b = laneState(ctx, run, lane).branch
  return pyTruthy(b) ? String(b) : laneBranch(ctx.config.branch, lane)
}

export function worktreesRoot(ctx: Ctx): string {
  ctx.config.needRepo()
  return ctx.config.worktrees as string
}

const verify = (go: string, ref: string) => git(['-C', go, 'rev-parse', '-q', '--verify', ref], { check: false }).code === 0

export interface SetupResult {
  ok: boolean
  pending?: boolean
  tail: string
}

function tailOf(log: string): string {
  let buf: Buffer
  try {
    buf = readFileSync(log)
  } catch {
    return ''
  }
  return pyStrip(buf.subarray(Math.max(0, buf.length - 400)).toString('utf8'))
}

function readText(p: string): string {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/**
 * Run (or wait for) the profile's worktreeSetup command in a lane worktree.
 *
 * The setup runs detached, in its own session, logging to the lane's setup-<kind>.log and writing
 * its exit code to setup-<kind>.rc, so a killed agent call does not kill it and a setup longer
 * than one call keeps going. Each call waits at most worktreeSetupWait seconds (LW_SETUP_TIMEOUT
 * overrides, default 480): a setup still running then reports pending, and the next call waits
 * for it instead of starting another. With start false, only a running setup is waited for (or
 * the exit code of one that ended since the last call read).
 */
export async function runSetup(ctx: Ctx, path: string, run: unknown, slug: string, kind: string, start: boolean): Promise<SetupResult | null> {
  const d = laneDir(ctx, run, slug)
  const log = join(d, `setup-${kind}.log`)
  const rc = join(d, `setup-${kind}.rc`)
  const pidf = join(d, `setup-${kind}.pid`)
  let proc: ReturnType<typeof spawnDetached> | null = null
  const raw = readJson(pidf, null)
  let saved: Obj = isObj(raw) ? raw : { pid: raw }
  const alive = () => pidAlive(saved.pid, saved.started)
  const running = !exists(rc) && alive()
  if (!running) {
    // Only waiting: a setup that ended since the last call is recorded with its exit code (a
    // slow call can miss its end), so the caller does not run it again.
    if (!start) return exists(rc) ? { ok: pyStrip(readText(rc)) === '0', tail: tailOf(log) } : null
    rmSync(rc, { force: true })
    // The exit code goes to a temporary file first, so a reader never sees it half written.
    proc = spawnDetached('bash -c "$LW_SETUP_CMD"; echo $? > "$LW_SETUP_RC.tmp" && mv "$LW_SETUP_RC.tmp" "$LW_SETUP_RC"', {
      cwd: path, logFile: log, env: { ...ctx.env, LW_SETUP_CMD: String(ctx.config.worktreeSetup), LW_SETUP_RC: rc },
    })
    saved = { pid: proc.pid, started: procStarted(proc.pid) }
    writeAtomic(pidf, pyJson(saved))
  }
  const deadline = nowSecs() + setupTimeoutSecs(ctx.config, ctx.env)
  while (!exists(rc) && nowSecs() < deadline) {
    if (proc !== null && proc.done() && !exists(rc)) break // the wrapper died without writing its code
    await sleep(200)
  }
  if (proc !== null && exists(rc)) await awaitExit(proc, 5000)
  const tail = tailOf(log)
  const code = pyStrip(readText(rc))
  if (!code) {
    if ((proc !== null && proc.done()) || !alive()) return { ok: false, tail }
    return { ok: false, pending: true, tail }
  }
  return { ok: code === '0', tail }
}

/**
 * Create or reuse a lane's worktree with absolute paths, and record it in the lane state.
 *
 * Default: the implementation worktree wf-<slug> on --branch (default: the profile's branch
 * template; reused if it exists, else from the local branch, else from origin/<branch>, else new
 * from origin/<base>). A new worktree (implementation or review) runs the profile's worktreeSetup.
 * --review: the detached review worktree review-<slug>, moved to the current origin/<branch>
 * (in local mode: the local branch). The base is the run plan's "base", else the profile's.
 * Also makes the scratch directory of the agents that start with this command (impl and brief, or
 * review); removing the implementation worktree removes all the lane's scratch directories.
 * --remove: remove the worktree (and, for the implementation one, the local branch). The
 * implementation one takes the lane's review worktree and its gate worktree gate-<lane> along (a
 * gate check still running there is stopped first); --review --remove removes only the review one.
 * Without --branch, a lane that already has one in its state keeps it.
 */
export async function cmdWorktree(a: Args, ctx: Ctx): Promise<number | void> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const go = ctx.config.needRepo()
  const base = String(runBase(ctx, a.run))
  const localMode = isLocal(ctx, a.run)
  // Local mode never talks to a remote: lanes branch from the local base and are reviewed there.
  const baseRef = localMode ? base : `origin/${base}`
  const wtRoot = worktreesRoot(ctx)
  mkdirSync(wtRoot, { recursive: true })
  const branch = pyTruthy(a.branch) ? a.branch : branchOf(ctx, a.run, slug)
  check(branch, BRANCH_RE, 'branch')
  const br = branch as string
  const path = join(wtRoot, a.review ? reviewWorktreeName(slug) : laneWorktreeName(slug))
  const budget = new LockBudget()
  if (a.remove) {
    const removed: string[] = []
    const kept: string[] = []
    const drop = (p: string, strict: boolean) => {
      if (!exists(p)) return
      const r = git(['-C', go, 'worktree', 'remove', '--force', p], { check: strict })
      // A best-effort removal that failed leaves the path: report it as kept, not removed.
      if (r.code === 0 || !exists(p)) removed.push(p)
      else kept.push(p)
    }
    // Jobs still running in a worktree that goes end first: the lane's, or the review agent's.
    await stopLaneJobs(ctx, a.run, slug, a.review === true)
    drop(path, true)
    if (!a.review) {
      // The lane is done: its review worktree and its gate worktree go with it, after any gate
      // check still running in the latter.
      await stopLaneGates(ctx, a.run, slug)
      drop(join(wtRoot, reviewWorktreeName(slug)), false)
      drop(join(wtRoot, gateWorktreeName(slug)), false)
      git(['-C', go, 'branch', '-D', br], { check: false })
      rmSync(join(laneDir(ctx, a.run, slug), 'scratch'), { recursive: true, force: true })
    }
    git(['-C', go, 'worktree', 'prune'], { check: false })
    out(ctx, { removed: path, worktrees: removed, ...(kept.length ? { kept } : {}) })
    return
  }
  if (!a.review) {
    // A finished lane never runs again: a merged one never, any other only once retried (the claim,
    // or the engine for a track lane, sets a retried lane active first). A stopped lane resumes.
    const st = laneState(ctx, a.run, slug)
    const status = pyTruthy(st.status) ? String(st.status) : ''
    if (FINISHED.has(status)) {
      const pr = pyTruthy(st.pr) ? ` (PR ${String(st.pr)})` : ''
      out(ctx, { refused: true, lane: slug, status,
        error: `lane ${slug} is ${status}${pr}: a finished lane must not run again${status === 'merged' ? '' : ' unless it is retried'}; end this lane without changing its state` })
      return 1
    }
  }
  for (const role of a.review ? ['review'] : ['impl', 'brief']) scratchDir(ctx, a.run, slug, role)
  let remote = false
  let reviewRef: string
  if (localMode) {
    reviewRef = br
    if (a.review && !verify(go, `refs/heads/${br}`)) throw new CliError(`branch ${br} does not exist yet`)
  } else {
    git(['-C', go, 'fetch', '-q', 'origin', base])
    remote = git(['-C', go, 'fetch', '-q', 'origin', `${br}:refs/remotes/origin/${br}`], { check: false }).code === 0
    reviewRef = `origin/${br}`
  }
  let created = false
  const isWorktree = () => exists(join(path, '.git'))
  if (a.review) {
    if (!localMode && !remote) throw new CliError(`origin/${br} does not exist yet`)
    if (isWorktree() && pyTruthy(ctx.config.worktreeSetup)) {
      // Never reset under a setup that still runs there: wait for it first, and record its end.
      const waited = await runSetup(ctx, path, a.run, slug, 'review', false)
      if (waited !== null) {
        await updateState(ctx, a.run, slug, { setup_ok_review: waited.ok }, budget)
        if (waited.pending) {
          out(ctx, { worktree: path, branch: null, created: false, setup: waited })
          return
        }
      }
    }
    if (isWorktree()) {
      // The review worktree never holds work: drop what a rerun left behind.
      // clean without -x keeps ignored files such as installed dependencies.
      git(['-C', path, 'reset', '-q', '--hard'])
      git(['-C', path, 'clean', '-fdq'])
      git(['-C', path, 'checkout', '-q', '--detach', reviewRef])
    } else {
      git(['-C', go, 'worktree', 'add', '-q', '--detach', path, reviewRef])
      created = true
    }
  } else if (!isWorktree()) {
    if (exists(join(runDir(ctx, a.run), 'DRAIN'))) {
      // Draining: lanes already under way finish; a lane that has no worktree yet never starts.
      out(ctx, { stop: true, drain: true, error: `run ${String(a.run)} is draining: lane ${slug} must not start` })
      return
    }
    refuseNewWork(ctx, a.run)
    if (verify(go, `refs/heads/${br}`)) git(['-C', go, 'worktree', 'add', '-q', path, br])
    else if (remote) git(['-C', go, 'worktree', 'add', '-q', '--track', '-b', br, path, `origin/${br}`])
    else git(['-C', go, 'worktree', 'add', '-q', '--no-track', '-b', br, path, baseRef])
    created = true
  }
  const head = pyStrip(git(['-C', path, 'rev-parse', 'HEAD']).stdout)
  const dirty = git(['-C', path, 'status', '--porcelain']).stdout.split('\n').filter((l) => l).length
  const counts = pySplit(git(['-C', path, 'rev-list', '--left-right', '--count', `${baseRef}...HEAD`]).stdout)
  const res: Obj = {
    worktree: path, branch: a.review ? null : br, head, created,
    dirty_files: dirty, behind_base: Number.parseInt(counts[0], 10), ahead_of_base: Number.parseInt(counts[1], 10),
  }
  const st = laneState(ctx, a.run, slug)
  if (!a.review) {
    const changes: Obj = { worktree: path, branch: br }
    if (!pyTruthy(st.stage)) changes.stage = 'impl'
    await updateState(ctx, a.run, slug, changes, budget)
  }
  if (pyTruthy(ctx.config.worktreeSetup)) {
    // A new worktree, or one whose setup never finished well (failed, still running, or cut
    // off with the agent call that ran it), (re)runs the setup or waits for the running one.
    const kind = a.review ? 'review' : 'impl'
    const key = a.review ? `setup_ok_${kind}` : 'setup_ok'
    if (created || st[key] !== true) {
      await updateState(ctx, a.run, slug, { [key]: false }, budget)
      const setup = await runSetup(ctx, path, a.run, slug, kind, true) as SetupResult
      res.setup = setup
      await updateState(ctx, a.run, slug, { [key]: setup.ok }, budget)
    }
  }
  out(ctx, res)
}

/**
 * Is head the approved head plus only clean branch updates? Returns [ok, reason, unknown]:
 * unknown names the argument that is no commit of this repository (not ok, but nothing was compared).
 *
 * Each commit on the branch's own line (first parents) after the approved head must be a merge of
 * the base that adds nothing: two parents, its second parent on the base, and its tree exactly
 * the automatic merge of its parents. A merge with a hand-resolved conflict or extra edits (an
 * "evil merge"), or any other commit, is new content nobody reviewed.
 */
export function cleanUpdate(ctx: Ctx, run: unknown, approved: string, head: string): [boolean, string, ('approved' | 'head')?] {
  const go = ctx.config.needRepo()
  const anc = git(['-C', go, 'merge-base', '--is-ancestor', approved, head], { check: false })
  if (anc.code === 1) return [false, `${approved} is not an ancestor of ${head}`]
  if (anc.code) {
    // The head first: a failed fetch leaves the new head missing, and that is worth another try.
    for (const [which, sha] of [['head', head], ['approved', approved]] as const) {
      if (git(['-C', go, 'cat-file', '-e', `${sha}^{commit}`], { check: false }).code) {
        return [false, `commit not found: the ${which} ${sha} (check the SHA, or the fetch failed)`, which]
      }
    }
    throw new CliError(`git merge-base --is-ancestor ${approved} ${head}: ${pyStrip(anc.stderr || anc.stdout).slice(-400)}`)
  }
  const base = String(runBase(ctx, run))
  const baseRef = isLocal(ctx, run) ? base : `origin/${base}`
  const log = git(['-C', go, 'log', '--first-parent', '--format=%H %P', `${approved}..${head}`]).stdout
  for (const ln of log.split('\n').filter((l) => l)) {
    const [sha, ...parents] = pySplit(ln)
    if (parents.length !== 2) return [false, `${sha.slice(0, 12)} is not a merge of the base`]
    if (git(['-C', go, 'merge-base', '--is-ancestor', parents[1], baseRef], { check: false }).code) {
      return [false, `${sha.slice(0, 12)} merges something that is not on ${base}`]
    }
    const auto = git(['-C', go, 'merge-tree', '--write-tree', '--no-messages', parents[0], parents[1]], { check: false })
    const tree = pyStrip(git(['-C', go, 'rev-parse', `${sha}^{tree}`]).stdout)
    if (auto.code || pyStrip(auto.stdout.split('\n')[0]) !== tree) {
      return [false, `${sha.slice(0, 12)} differs from the automatic merge of its parents (a hand-resolved conflict or extra edits)`]
    }
  }
  return [true, '']
}

export const SHA_RE = /^[0-9a-f]{7,40}$/

/** Fetch origin, unless the run is local (head-check and the owner gate compare against it). */
export function fetchOrigin(ctx: Ctx, run: unknown): void {
  if (!isLocal(ctx, run)) git(['-C', ctx.config.needRepo(), 'fetch', '-q', 'origin'], { check: false })
}

/**
 * Is --head (or the head --pr has now, read here and printed) the --approved head, or a clean
 * branch update of it (see cleanUpdate)? A commit that is not found is ok false with "unknown".
 */
export async function cmdHeadCheck(a: Args, ctx: Ctx): Promise<void> {
  check(a.lane, SLUG_RE, 'lane slug')
  const byPr = pyTruthy(a.pr)
  if (byPr === pyTruthy(a.head)) throw new CliError('give exactly one of --head and --pr')
  if (byPr && isLocal(ctx, a.run)) throw new CliError('--pr needs GitHub PRs; this run is local')
  for (const v of byPr ? [a.approved] : [a.approved, a.head]) {
    if (!fullmatch(SHA_RE, v ?? '')) throw new CliError('--approved and --head must be commit shas')
  }
  const approved = a.approved as string
  let head = a.head as string
  if (byPr) {
    try {
      head = String(dig(asObj(ghApi(ctx, `repos/${ghRepo(ctx)}/pulls/${a.pr as number}`)), 'head', 'sha') ?? '')
    } catch (e) {
      if (!isGhFailure(e)) throw e
      out(ctx, { error: e.message })
      return
    }
    if (!fullmatch(SHA_RE, head)) {
      out(ctx, { error: `PR ${a.pr as number}: gh returned no head sha` })
      return
    }
  }
  const checked = byPr ? { head } : {}
  if (approved === head) {
    out(ctx, { ok: true, same: true, ...checked })
    return
  }
  fetchOrigin(ctx, a.run)
  const [ok, reason, unknown] = cleanUpdate(ctx, a.run, approved, head)
  out(ctx, ok ? { ok: true, branch_update: true, ...checked } : { ok, ...(unknown ? { unknown } : {}), reason, ...checked })
}

/**
 * Record the paths a lane's head changed since it left the base (git diff --name-only
 * <merge-base>..<head>) as its state's `touched`: lw claim treats them as touched like the declared
 * touches, and lw status lists the ones outside them.
 */
export async function cmdTouched(a: Args, ctx: Ctx): Promise<void> {
  const slug = check(a.lane, SLUG_RE, 'lane slug') as string
  if (!fullmatch(SHA_RE, a.head ?? '')) throw new CliError('--head must be a commit sha (hex)')
  const go = ctx.config.needRepo()
  const base = String(runBase(ctx, a.run))
  fetchOrigin(ctx, a.run)
  const baseRef = isLocal(ctx, a.run) ? base : `origin/${base}`
  const mb = pyStrip(git(['-C', go, 'merge-base', baseRef, a.head]).stdout)
  const touched = git(['-C', go, 'diff', '--name-only', '--no-renames', mb, a.head]).stdout.split('\n').filter((x) => x)
  await updateState(ctx, a.run, slug, { touched, touched_head: a.head }, new LockBudget())
  const l = asObj(planLanes(runPlan(ctx, a.run)).map(asObj).find((x) => x.slug === slug) ?? {})
  out(ctx, { lane: slug, head: a.head, touched, outside_touches: outsideTouches(l, { touched }) })
}

function checkedOutBranches(go: string): Set<string> {
  const res = new Set<string>()
  for (const ln of git(['-C', go, 'worktree', 'list', '--porcelain']).stdout.split('\n')) {
    if (ln.startsWith('branch ')) res.add(ln.slice(ln.indexOf(' ') + 1).replace('refs/heads/', ''))
  }
  return res
}

/**
 * Create the run's base branch (the plan's "base") from the profile's base if it is missing.
 *
 * Local mode needs a base that no worktree has checked out, because lanes are merged into it with
 * plumbing commands, not in a checkout.
 */
export async function cmdEnsureBase(a: Args, ctx: Ctx): Promise<number | void> {
  const go = ctx.config.needRepo()
  const base = runBase(ctx, a.run)
  const src = String(ctx.config.base)
  const localMode = isLocal(ctx, a.run)
  check(base, BRANCH_RE, 'base')
  const b = base as string
  let created = false
  if (localMode) {
    if (!verify(go, `refs/heads/${b}`)) {
      git(['-C', go, 'branch', b, src])
      created = true
    }
    if (checkedOutBranches(go).has(b)) {
      out(ctx, { ok: false, base: b, error: `${b} is checked out in a worktree; local mode merges into a branch nobody has checked out` })
      return 1
    }
  } else {
    git(['-C', go, 'fetch', '-q', 'origin'], { check: false })
    if (!verify(go, `refs/remotes/origin/${b}`)) {
      git(['-C', go, 'push', '-q', 'origin', `refs/remotes/origin/${src}:refs/heads/${b}`])
      created = true
    }
  }
  out(ctx, { ok: true, base: b, from: src, created, mode: runMode(ctx, a.run) })
}

/**
 * Local mode: squash-merge a lane branch into the run's base branch without a checkout.
 *
 * The merge is computed with `git merge-tree --write-tree` and committed with commit-tree; the
 * base ref moves with a compare-and-swap, so a concurrent move is retried once, never lost.
 */
export async function cmdLocalMerge(a: Args, ctx: Ctx): Promise<void> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const go = ctx.config.needRepo()
  const base = String(runBase(ctx, a.run))
  const branch = branchOf(ctx, a.run, slug)
  const budget = new LockBudget()
  const head = pyStrip(git(['-C', go, 'rev-parse', `refs/heads/${branch}`]).stdout)
  if (pyTruthy(a.head) && head !== a.head) {
    out(ctx, { status: 'head_moved', head })
    return
  }
  if (checkedOutBranches(go).has(base)) {
    out(ctx, { status: 'merge_blocked', notes: `${base} is checked out in a worktree; local runs land on a branch nobody has checked out (lw ensure-base)` })
    return
  }
  for (let i = 0; i < 2; i++) {
    const baseSha = pyStrip(git(['-C', go, 'rev-parse', `refs/heads/${base}`]).stdout)
    const r = git(['-C', go, 'merge-tree', '--write-tree', '--name-only', '--no-messages', baseSha, head], { check: false })
    const lines = r.stdout.split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    if (r.code === 1) {
      out(ctx, { status: 'conflict', files: lines.slice(1).filter((l) => l), notes: `${branch} conflicts with ${base}` })
      return
    }
    if (r.code) throw new CliError(`git merge-tree: ${pyStrip(r.stderr || r.stdout).slice(-300)}`)
    const tree = lines[0]
    if (tree === pyStrip(git(['-C', go, 'rev-parse', `${baseSha}^{tree}`]).stdout)) {
      await updateState(ctx, a.run, slug, { status: 'merged', merge_sha: baseSha }, budget)
      out(ctx, { status: 'merged', merge_sha: baseSha, noop: true })
      return
    }
    const msg = pyTruthy(a.message) ? String(a.message) : `${branch} (lane ${slug})`
    const commit = pyStrip(git(['-C', go, 'commit-tree', tree, '-p', baseSha, '-m', msg]).stdout)
    if (git(['-C', go, 'update-ref', `refs/heads/${base}`, commit, baseSha], { check: false }).code === 0) {
      await updateState(ctx, a.run, slug, { status: 'merged', merge_sha: commit }, budget)
      out(ctx, { status: 'merged', merge_sha: commit })
      return
    }
  }
  out(ctx, { status: 'retry', notes: `${base} kept moving during the merge` })
}
