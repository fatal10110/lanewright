// The merge agent's gates (the old Python CLI: gate_* , stop_gate, cmd_gate, cmd_owner_approve): CI and review
// threads on GitHub, local checks run detached in a gate worktree once per head, and the owner's
// approval of a head (or a clean branch update of it).
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CLOSING_GATE, NAME_RE, SLUG_RE, gateWorktreeName } from '../shared/names.ts'
import type { GateSpec } from '../shared/names.ts'
import type { Args } from './args.ts'
import { baseChecks, noteBaseRed } from './basered.ts'
import { brokerAlive, reqDir } from './brokers.ts'
import { ciPollSecs, pollSecs } from './config.ts'
import { CliError } from './errors.ts'
import { exists, globSorted, listSorted, readJson, writeAtomic } from './fsx.ts'
import { earlyDriver, stopGate, stopGates } from './gatestop.ts'
import { branchOf, cleanUpdate, fetchOrigin, git, isLocal, laneState, runBase, runGates, worktreesRoot } from './git.ts'
import { checkSummary, closingRefs, defuse, ghRepo, isGhFailure, keepBrokerAlive, mergeTexts, openIssue, unresolvedThreads } from './github.ts'
import type { IssueRef } from './github.ts'
import { check, laneDir, out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { laneIssues } from './landed.ts'
import { asObj, isObj, updateState } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { planLanes, runPlan } from './plan.ts'
import { pidAlive, procStarted, shellQuote, spawnDetached } from './proc.ts'
import { pyJson, pyRepr, pySplitlines, pyStr, pyTruthy } from './pycompat.ts'
import { LockBudget, nowRounded, nowSecs, sharedWait } from './wait.ts'

type GateResult = Obj & { state: string }
type GateFn = (a: Args, ctx: Ctx, g: GateSpec, start: boolean) => Promise<GateResult>

const FULL_SHA_RE = /^[0-9a-f]{40}$/
const SHA_RE = /^[0-9a-f]{7,40}$/

export function gateSpec(ctx: Ctx, run: unknown, name: string): GateSpec {
  const gates = runGates(ctx, run)
  const g = gates.find((x) => x.name === name)
  if (g) return g
  if (name === CLOSING_GATE) return { name, kind: CLOSING_GATE }
  throw new CliError(`unknown gate ${pyRepr(name)}; this run's gates: ${gates.map((x) => pyStr(x.name)).join(', ') || 'none'}`)
}

/** When a ci gate first saw this head (epoch seconds), kept per lane and head so it survives between `lw gate` calls. */
function ciFirstSeen(ctx: Ctx, a: Args): number {
  const d = join(laneDir(ctx, a.run, a.lane), 'gates')
  const p = join(d, `ci-${String(a.head).slice(0, 12)}.seen`)
  const s = readJson(p, null)
  if (isObj(s) && typeof s.first_seen === 'number') return s.first_seen
  const now = nowSecs()
  writeAtomic(p, pyJson({ head: a.head, first_seen: now }))
  return now
}

async function gateCi(a: Args, ctx: Ctx): Promise<GateResult> {
  const first = ciFirstSeen(ctx, a)
  const { pending, failed, passed, missing, none } = checkSummary(ctx, a.head)
  if (none) {
    // Nothing started: wait out the grace period (from the first time this gate saw the head), then decide.
    const grace = ctx.config.ciGraceSecs
    const left = first + grace - nowSecs()
    if (left > 0) return { state: 'pending', pending, missing, grace_left_secs: Math.ceil(left) }
    const required = ctx.config.requiredChecks.map(String)
    if (!required.length) return { state: 'pass', passed: 0, notes: `no CI started within ${grace}s of the first check; no checks are required` }
    return { state: 'fail', failed, missing: required, notes: `no CI started: no check run or status on ${String(a.head)} ${grace}s after the gate first saw it; required: ${required.join(', ')}` }
  }
  if (failed.length && !pending.length) return ciFailed(a, ctx, failed)
  if (!pending.length && !missing.length) {
    await noteBaseRed(ctx, a.run, a.lane as string, new Map(), false)
    return { state: 'pass', passed: passed.length }
  }
  return { state: 'pending', pending, missing }
}

/**
 * A failed ci gate, compared with the base branch. Every failed check red on the base too: state
 * base_red, and the lane waits. The plan's base fix lane (fixesBase) never does: its failures are its
 * own. A head that waited and still shows the same runs once the base is green: stale_base, rerun them.
 */
async function ciFailed(a: Args, ctx: Ctx, failed: Obj[]): Promise<GateResult> {
  const lane = a.lane as string
  if (planLanes(runPlan(ctx, a.run)).map(asObj).some((l) => l.slug === lane && l.fixesBase === true)) return { state: 'fail', failed }
  const base = pyStr(runBase(ctx, a.run))
  const names = failed.map((f) => pyStr(f.name))
  let red = new Map<string, string>()
  try {
    red = baseChecks(ctx, base, names).red
  } catch (e) {
    // The base cannot be read: the failure counts as the lane's own.
    if (!isGhFailure(e)) throw e
  }
  const onBase = names.filter((n) => red.has(n))
  const waits = onBase.length === names.length
  await noteBaseRed(ctx, a.run, lane, red, waits)
  const d = join(laneDir(ctx, a.run, lane), 'gates')
  const heldFile = join(d, `base-red-${(a.head as string).slice(0, 12)}.json`)
  const runs = failed.map((f) => `${pyStr(f.name)}:${pyStr(f.job_id)}`)
  if (waits) {
    mkdirSync(d, { recursive: true })
    writeAtomic(heldFile, pyJson({ runs }))
    return { state: 'base_red', failed, base_red: onBase, base: { branch: base, sha: red.get(onBase[0]!)! }, notes: `red on ${base} too: ${onBase.join(', ')}` }
  }
  if (onBase.length) return { state: 'fail', failed, base_red: onBase }
  const held = asObj(readJson(heldFile, null)).runs
  // Only a job can be rerun: a commit status has none.
  if (Array.isArray(held) && failed.every((f) => f.job_id) && runs.every((r) => held.includes(r))) {
    rmSync(heldFile, { force: true })
    return { state: 'fail', failed, stale_base: names }
  }
  return { state: 'fail', failed }
}

async function gateThreads(a: Args, ctx: Ctx): Promise<GateResult> {
  const open = unresolvedThreads(ctx, a.pr as number)
  return open.length ? { state: 'fail', threads: open } : { state: 'pass' }
}

/**
 * Would the merge close an issue the lane must leave open? It may close its plan issues and the ones
 * it recorded (`lw state --set closes=n,n`). An unexpected one in the description fails the gate: the
 * description can be edited. One only in the squash commit's default message cannot be fixed without
 * rewriting pushed commits, so the gate passes with `merge_args`, a message that no longer closes it.
 */
async function gateClosing(a: Args, ctx: Ctx): Promise<GateResult> {
  const lane = a.lane as string
  const planned = laneIssues(ctx, a.run, lane)
  const recorded = (String(laneState(ctx, a.run, lane).closes ?? '').match(/\d+/g) ?? []).map(Number)
  const allowed = new Set<IssueRef>([...planned, ...recorded])
  // Without a plan there is nothing to compare with (a gate run by hand).
  if (!planLanes(runPlan(ctx, a.run)).map(asObj).some((l) => l.slug === lane)) return { state: 'pass', notes: 'the run has no plan for this lane: not checked' }
  const { description, linked, title, message } = mergeTexts(ctx, a.pr as number)
  const known = new Map<IssueRef, boolean>()
  const unexpected = (refs: IssueRef[]) => [...new Set(refs)].filter((r) => {
    if (allowed.has(r)) return false
    if (!known.has(r)) known.set(r, openIssue(ctx, r))
    return known.get(r)
  })
  const list = (refs: IssueRef[]) => refs.map((r) => (typeof r === 'number' ? `#${r}` : r)).join(', ')
  const bad = unexpected([...description, ...linked])
  if (bad.length) {
    // A link made by hand is not in the text: a description edit cannot remove it.
    const byHand = bad.filter((r) => !description.includes(r))
    const hand = byHand.length ? `. No keyword names ${list(byHand)}: linked by hand, remove it in the PR's Development list` : ''
    return { state: 'fail', issues: bad, notes: `${CLOSING_GATE}: the PR would close ${list(bad)}, which this lane must leave open: edit the description (Part of, or leaves it open; no closing keyword before the number, not even negated or in code)${hand}` }
  }
  const repo = ghRepo(ctx)
  const inMessage = unexpected(closingRefs(`${title}\n${message}`, repo))
  if (!inMessage.length) return { state: 'pass' }
  const d = join(laneDir(ctx, a.run, lane), 'gates')
  mkdirSync(d, { recursive: true })
  const args = Object.entries({ commit_title: title, commit_message: message }).map(([field, text]) => {
    const f = join(d, `${CLOSING_GATE}-${(a.head as string).slice(0, 12)}.${field}`)
    writeAtomic(f, defuse(text, repo, new Set(inMessage)))
    return `-F ${shellQuote(`${field}=@${f}`)}`
  })
  return { state: 'pass', issues: inMessage, merge_args: args.join(' '), notes: `${CLOSING_GATE}: the default squash message would close ${list(inMessage)}: merge with merge_args, or edit the message when merging by hand` }
}

function readLines(p: string): string[] {
  try {
    return pySplitlines(readFileSync(p, 'utf8'))
  } catch {
    return []
  }
}

/**
 * Run a local command on the head, once per head, in the background; poll its result.
 *
 * With start false a gate that is neither finished nor running is reported queued: cmdGate runs
 * a lane's local gates one at a time, since they share one worktree.
 *
 * The command runs in a detached gate worktree (gate-<lane>) checked out at the head, after the
 * gate's setup (default: the profile's worktreeSetup), with a deadline of timeoutMin minutes (see
 * gateScript). Its result is kept per head, so asking again never reruns a finished check.
 */
async function gateLocal(a: Args, ctx: Ctx, g: GateSpec, start: boolean): Promise<GateResult> {
  const lane = a.lane as string
  const head = a.head as string
  const d = join(laneDir(ctx, a.run, lane), 'gates')
  mkdirSync(d, { recursive: true })
  const key = `${check(g.name, NAME_RE, 'gate name')}-${head.slice(0, 12)}`
  const resF = join(d, `${key}.json`)
  const logF = join(d, `${key}.log`)
  const pidF = join(d, `${key}.pid`)
  const known = (): GateResult | null => {
    // The leader first, then the result: a check writes its result before it ends, so one that ends
    // between the two reads is seen with its result, never as dead without one (and started again).
    const info = asObj(readJson(pidF, {}))
    const running = pidAlive(info.pid, info.started)
    const res = readJson(resF, null)
    if (res !== null) {
      const r = asObj(res)
      if (r.rc === 0) return { state: 'pass' }
      const tail = readLines(logF).slice(-80)
      const ci = join(laneDir(ctx, a.run, lane), 'ci')
      mkdirSync(ci, { recursive: true })
      const f = join(ci, `gate-${key}.md`)
      const rc = Object.hasOwn(r, 'rc') ? pyStr(r.rc) : 'None'
      writeAtomic(f, `# Gate ${pyStr(g.name)} failed at ${head}\n\nCommand: \`${pyStr(g.run)}\` (exit ${rc})\n\n\`\`\`\n${tail.join('\n')}\n\`\`\`\n`)
      return { state: 'fail', rc: r.rc ?? null, file: f }
    }
    return running ? { state: 'pending', running: g.name } : null
  }
  const seen = known()
  if (seen) return seen
  if (!start) return { state: 'pending', queued: g.name }
  const begin = async (): Promise<GateResult> => {
    // Every local gate of the lane shares the gate worktree, and cmdGate starts them one at a time:
    // whatever still runs there belongs to an older head. Stop all of it first (its whole session,
    // whatever process group a command moved to), so two checks never share files.
    await stopGates(d)
    if (ctx.config.earlyGates && lanesChecking(ctx, a.run, lane) >= ctx.config.localGateSlots) return { state: 'pending', queued: g.name }
    startCheck(a, ctx, g, { resF, logF, pidF })
    return { state: 'pending', started: g.name }
  }
  if (!ctx.config.earlyGates) return begin()
  // The merge agent and the lane's early run may both be here, and the slots are the whole run's.
  return new LockBudget().with(gateLock(ctx, a.run), async () => {
    const again = known()
    if (again) return again
    const driver = asObj(readJson(earlyDriver(d), {}))
    // A newer head took over while this early run waited for the lock: it starts nothing.
    if (a.follow && driver.pid !== process.pid) return { state: 'pending', queued: g.name }
    // An early run for another head would start its checks over this one's: it ends here.
    if (driver.head !== undefined && driver.head !== head) await stopGate(earlyDriver(d))
    return begin()
  })
}

const gateLock = (ctx: Ctx, run: unknown): string => join(runDir(ctx, run), 'gate-slots.lock')

/** How many other lanes of the run have a local check running (its process alive, no result yet). */
function lanesChecking(ctx: Ctx, run: unknown, own: string): number {
  const lanes = join(runDir(ctx, run), 'lanes')
  return listSorted(lanes).filter((lane) => lane !== own && globSorted(join(lanes, lane, 'gates'), '*.pid').some((f) => {
    const info = asObj(readJson(f, {}))
    return pidAlive(info.pid, info.started) && !exists(`${f.slice(0, -'.pid'.length)}.json`)
  })).length
}

/** Check the head out in the lane's gate worktree and start one local gate there, detached. */
function startCheck(a: Args, ctx: Ctx, g: GateSpec, files: { resF: string, logF: string, pidF: string }): void {
  const lane = a.lane as string
  const head = a.head as string
  const { resF, logF, pidF } = files
  const go = ctx.config.needRepo()
  const path = join(worktreesRoot(ctx), gateWorktreeName(lane))
  if (!isLocal(ctx, a.run)) {
    const branch = branchOf(ctx, a.run, lane)
    git(['-C', go, 'fetch', '-q', 'origin', `${branch}:refs/remotes/origin/${branch}`], { check: false })
  }
  if (exists(join(path, '.git'))) {
    git(['-C', path, 'reset', '-q', '--hard'])
    git(['-C', path, 'clean', '-fdq'])
    git(['-C', path, 'checkout', '-q', '--detach', head])
  } else {
    git(['-C', go, 'worktree', 'add', '-q', '--detach', path, head])
  }
  // The setup is deliberately not quoted: it is a shell command line of the profile's.
  const rawSetup = Object.hasOwn(g, 'setup') ? g.setup : ctx.config.worktreeSetup
  const setup = pyTruthy(rawSetup) ? String(rawSetup) : 'true'
  const timeoutMin = Object.hasOwn(g, 'timeoutMin') ? Number(g.timeoutMin) : 30
  const proc = spawnDetached(gateScript(setup, String(g.run), timeoutMin, resF), { cwd: path, logFile: logF, env: ctx.env })
  writeAtomic(pidF, pyJson({ pid: proc.pid, started: procStarted(proc.pid), head, ts: nowSecs() }))
}

/**
 * The shell script of a local gate check: the setup, then the command with a deadline, then its
 * exit code as {"rc": N} in resF (written to a temporary file first, so a reader never sees half).
 *
 * The deadline needs no GNU `timeout`: a watchdog subshell sleeps timeoutMin minutes (fractions
 * allowed, at least 1 s; 0 or less: no deadline; not a number: 30), then writes {"rc": 124}, as
 * `timeout` exits, and sends SIGTERM to the check's whole process group (the session leader this
 * script runs as, the command and everything it started there), itself included, so no other
 * code is written. A command that ends first kills the watchdog, whose trap stops its sleep.
 */
export function gateScript(setup: string, run: string, timeoutMin: number, resF: string): string {
  const q = shellQuote(resF)
  const result = (rc: string) => `printf '{"rc": %d}' ${rc} > ${q}.tmp && mv ${q}.tmp ${q}`
  const cmd = `bash -c ${shellQuote(run)}`
  const secs = Number.isFinite(timeoutMin) ? Math.max(timeoutMin > 0 ? 1 : 0, Math.round(timeoutMin * 60)) : 30 * 60
  const timed = secs > 0
    ? `( trap 'kill $s 2>/dev/null; exit 0' TERM; sleep ${secs} & s=$!; wait $s && { ${result('124')}; kill -TERM 0; } ) & w=$!; `
      + `${cmd}; rc=$?; kill $w 2>/dev/null`
    : `${cmd}; rc=$?`
  return `if ( ${setup} ); then ${timed}; else rc=$?; fi; ${result('$rc')}`
}

async function gateOwner(a: Args, ctx: Ctx): Promise<GateResult> {
  const raw = readJson(join(laneDir(ctx, a.run, a.lane), 'owner-approval.json'), null)
  const ap = asObj(raw)
  if (!pyTruthy(raw) || !isObj(raw) || (pyTruthy(a.pr) && pyTruthy(ap.pr) && Number(ap.pr) !== Number(a.pr))) {
    return { state: 'awaiting_owner', notes: 'no owner approval for this PR' }
  }
  if (ap.head === a.head) return { state: 'pass', approved: a.head }
  fetchOrigin(ctx, a.run)
  const [ok, reason, unknown] = cleanUpdate(ctx, a.run, String(ap.head), a.head as string)
  if (ok) return { state: 'pass', approved: ap.head, branch_update: true }
  // A head that is not found is worth another run; an approved one that is not needs the owner.
  if (unknown === 'head') return { state: 'error', unknown, notes: reason }
  if (unknown) return { state: 'awaiting_owner', unknown, notes: `the owner approved ${pyStr(ap.head)}; ${reason}` }
  return { state: 'awaiting_owner', notes: `the owner approved ${pyStr(ap.head)}; ${String(a.head)} is not that head or a clean branch update of it: ${reason}` }
}

export const GATE_FNS: Readonly<Record<string, GateFn>> = {
  ci: (a, ctx) => gateCi(a, ctx),
  threads: (a, ctx) => gateThreads(a, ctx),
  local: gateLocal,
  'owner-approval': (a, ctx) => gateOwner(a, ctx),
  [CLOSING_GATE]: (a, ctx) => gateClosing(a, ctx),
}

const onGitHub = (g: GateSpec) => g.kind === 'ci' || g.kind === 'threads' || g.kind === CLOSING_GATE

/**
 * lw gate --early: a detached `lw gate --follow` runs the lane's local gates on this head, one at a
 * time and as slots free up, and this call returns at once. An older head's run and checks stop first.
 */
async function startEarly(a: Args, ctx: Ctx, specs: readonly GateSpec[]): Promise<void> {
  if (!ctx.config.earlyGates) throw new CliError('--early needs profile earlyGates')
  if (specs.some((g) => g.kind !== 'local')) throw new CliError('--early takes local gates only')
  const d = join(laneDir(ctx, a.run, a.lane), 'gates')
  mkdirSync(d, { recursive: true })
  const started = await new LockBudget().with(gateLock(ctx, a.run), async () => {
    const old = asObj(readJson(earlyDriver(d), {}))
    if (old.head === a.head && pidAlive(old.pid, old.started)) return false
    await stopGate(earlyDriver(d))
    await stopGates(d, a.head)
    const cmd = [process.execPath, ctx.cliPath, '--state', String(ctx.config.state), 'gate', '--run', String(a.run), '--lane', String(a.lane),
      '--head', String(a.head), '--gates', specs.map((g) => pyStr(g.name)).join(','), '--follow']
    const proc = spawnDetached(`exec ${cmd.map(shellQuote).join(' ')}`, { cwd: runDir(ctx, a.run), logFile: join(d, 'early.log'), env: ctx.env })
    writeAtomic(earlyDriver(d), pyJson({ pid: proc.pid, started: procStarted(proc.pid), head: a.head, ts: nowSecs() }))
    return true
  })
  out(ctx, { state: 'pending', head: a.head, early: started ? 'started' : 'running' })
}

/**
 * Run the named gates on a head until they all pass, one fails, or --wait runs out.
 *
 * state: pass (all passed) | fail (the first failing gate, in order) | base_red (ci failed only on
 * checks that are red on the base too) | awaiting_owner | pending
 * (still running at the deadline: run it again) | error.
 */
export async function cmdGate(a: Args, ctx: Ctx): Promise<void> {
  check(a.lane, SLUG_RE, 'lane slug')
  const names = String(a.gates ?? '').split(',').filter((n) => n)
  if (!SHA_RE.test(typeof a.head === 'string' ? a.head : '')) throw new CliError('--head must be a commit sha (hex)')
  const specs = names.map((n) => gateSpec(ctx, a.run, n))
  if (isLocal(ctx, a.run) && specs.some(onGitHub)) throw new CliError('ci, threads and closing-refs gates need GitHub PRs; this run is local')
  if (a.early) return startEarly(a, ctx, specs)
  if (a.rerun) {
    for (const g of specs) {
      if (g.kind === 'local') {
        // Stop the check if it still runs, so a rerun never starts a second copy beside it.
        const key = join(laneDir(ctx, a.run, a.lane), 'gates', `${pyStr(g.name)}-${(a.head as string).slice(0, 12)}`)
        await stopGate(`${key}.pid`)
        rmSync(`${key}.json`, { force: true })
      }
    }
  }
  if (specs.some(onGitHub) && !pyTruthy(a.pr) && !isLocal(ctx, a.run)) throw new CliError('--pr is required for ci, threads and closing-refs gates')
  // The early run (--follow) is nobody's call: it lasts until its checks do.
  const turn = sharedWait(ctx, a.run, a.broker ? `broker.${String(a.broker)}` : `${String(a.lane)}.gate`, a.follow ? 0 : a.wait)
  const deadline = a.follow ? Infinity : nowSecs() + turn.secs
  const report = (res: Obj) => {
    turn.end()
    out(ctx, res.state === 'pending' ? { ...res, ...turn.note() } : res)
  }
  // Its starter records it while holding the lock: wait for that before looking at the record.
  if (a.follow) await new LockBudget().with(gateLock(ctx, a.run), () => {})
  const driverFile = earlyDriver(join(laneDir(ctx, a.run, a.lane), 'gates'))
  const slow = specs.some(onGitHub)
  const pollS = slow ? ciPollSecs(ctx.env) : pollSecs(ctx.env)
  let errors = 0
  for (;;) {
    const stopped = a.follow && stopRequested(ctx, a.run)
    if (stopped || (a.follow && asObj(readJson(driverFile, {})).pid !== process.pid)) {
      // Its output goes to early.log: one object there too.
      report({ state: 'pending', head: a.head, ...(stopped ? { stop: true } : { early: 'superseded' }) })
      return
    }
    keepBrokerAlive(ctx, a)
    const results: Obj[] = []
    let pending = false
    let localBusy = false
    try {
      for (const g of specs) {
        const fn = GATE_FNS[g.kind as string]
        if (!fn) throw new CliError(`gate ${pyRepr(g.name)}: unknown kind ${pyRepr(g.kind)}`)
        // Read the description once, when nothing before it is still running: right before the merge.
        if (g.kind === CLOSING_GATE && pending) continue
        const r0 = await fn(a, ctx, g, !localBusy)
        localBusy = localBusy || (g.kind === 'local' && r0.state === 'pending')
        const r: GateResult = { ...r0, gate: g.name, kind: g.kind }
        results.push(r)
        if (r.state === 'fail' || r.state === 'base_red' || r.state === 'awaiting_owner' || r.state === 'error') {
          report({ state: r.state, gate: g.name, kind: g.kind, head: a.head, result: r, gates: results })
          return
        }
        pending = pending || r.state === 'pending'
      }
      errors = 0
    } catch (e) {
      if (!isGhFailure(e)) throw e
      errors++
      if (errors >= 3) {
        report({ state: 'error', head: a.head, error: e.message })
        return
      }
      pending = true
    }
    if (!pending) {
      report({ state: 'pass', head: a.head, gates: results })
      return
    }
    if (stopRequested(ctx, a.run)) {
      report({ state: 'pending', head: a.head, stop: true })
      return
    }
    if (nowSecs() >= deadline) {
      report({ state: 'pending', head: a.head, gates: results })
      return
    }
    await sleep(Math.min(pollS, Math.max(deadline - nowSecs(), 0.05)) * 1000)
  }
}

/**
 * Record the owner's approval of one PR head and queue a merge request from <lane>/owner.
 *
 * Run only by the session the owner talks to, on the owner's explicit words; no agent runs it.
 */
export async function cmdOwnerApprove(a: Args, ctx: Ctx): Promise<void> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  if (!FULL_SHA_RE.test(typeof a.head === 'string' ? a.head : '')) throw new CliError('--head must be the full 40-character head sha the owner approved')
  if (!pyTruthy(a.pr) && !isLocal(ctx, a.run)) throw new CliError('--pr is required: the PR the owner approved')
  writeAtomic(join(laneDir(ctx, a.run, slug), 'owner-approval.json'), pyJson({ pr: a.pr, head: a.head, ts: nowRounded() }))
  const rid = `${slug}-owner-${randomUUID().replaceAll('-', '').slice(0, 8)}`
  const req = { id: rid, type: 'merge', from: `${slug}/owner`, question: pyJson({ pr: a.pr, head: a.head }), worktree: '', ts: nowRounded() }
  writeAtomic(join(reqDir(ctx, a.run, 'new'), `${rid}.json`), pyJson(req))
  await updateState(ctx, a.run, slug, { status: 'active', stage: 'merge', owner_approved: a.head }, new LockBudget())
  out(ctx, { approved: true, id: rid, merger_alive: brokerAlive(ctx, a.run, 'merge') })
}
