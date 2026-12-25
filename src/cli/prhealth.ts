// The health of the run's open lane PRs: a conflicting PR runs no `pull_request` workflow, so its CI
// is silently absent. The merger's lw take, lw watch and lw status read each PR's mergeable_state (at
// most once per CI poll) into <run>/pr-health.json; `dirty` puts one `conflict` message in the lane's
// implementation box, once per head and base. A `ready` send reads its own PR at once.
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FINISHED, SATISFIED } from '../shared/status.ts'
import { ciPollSecs } from './config.ts'
import { CliError } from './errors.ts'
import { readJson, writeAtomic } from './fsx.ts'
import { checkSummary, dig, ghApi, ghRepo, isGhFailure } from './github.ts'
import { isLocal, runGates } from './git.ts'
import { laneDir, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { allStates, asObj, drainMessages, isObj, putMessage } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { pyJson, pyStr } from './pycompat.ts'
import { LockBudget, nowSecs } from './wait.ts'

/** Marks the `conflict` messages sent from here, so only they are ever retired. */
const SENDER = 'pr-health'

interface LaneHealth {
  pr: number
  head: string
  /** When this head was first seen (epoch seconds): missing CI is reported after ciGraceSecs. */
  headSeen: number
  /** The conflict GitHub last reported; kept while it answers `unknown`. `since` names the spell. */
  dirty: { head: string, base: string, baseRef: string, since: number } | null
  /** Required checks with no run on `head`; [] once all started, null when not looked up. */
  missing: string[] | null
  /** The head:base of the last conflict the lane was told. */
  told: string
}

interface Health { checked_at: number, lanes: Record<string, LaneHealth> }

interface Reading { head: string, base: string, baseRef: string, mergeable: string, open: boolean }

export interface Conflict { pr: number, head: string, base: string, since: number }
export interface NoCi { pr: number, head: string, missing: string[] }

const file = (ctx: Ctx, run: unknown) => join(runDir(ctx, run), 'pr-health.json')

function load(ctx: Ctx, run: unknown): Health {
  const h = asObj(readJson(file(ctx, run), {}))
  return { checked_at: Number(h.checked_at ?? 0), lanes: asObj(h.lanes) as unknown as Record<string, LaneHealth> }
}

/** Change the run's record under its lock. */
function update<T>(ctx: Ctx, run: unknown, fn: (h: Health) => T | Promise<T>): Promise<T> {
  return new LockBudget().with(join(runDir(ctx, run), 'pr-health.lock'), async () => {
    const h = load(ctx, run)
    const res = await fn(h)
    writeAtomic(file(ctx, run), pyJson(h))
    return res
  })
}

/** Whether this run has PRs to read: not local, and the profile names a repository. */
const hasPrs = (ctx: Ctx, run: unknown): boolean => !isLocal(ctx, run) && !!ghRepo(ctx)

/** The checks every head must start: none without a ci gate or without requiredChecks. */
function requiredChecks(ctx: Ctx, run: unknown): string[] {
  return runGates(ctx, run).some((g) => g.kind === 'ci') ? ctx.config.requiredChecks.map(String) : []
}

function readPr(ctx: Ctx, pr: number): Reading {
  const p = asObj(ghApi(ctx, `repos/${ghRepo(ctx)}/pulls/${pr}`))
  return {
    head: String(dig(p, 'head', 'sha')),
    base: String(asObj(p.base).sha ?? ''),
    baseRef: String(asObj(p.base).ref ?? ''),
    mergeable: String(p.mergeable_state ?? 'unknown'),
    open: p.state !== 'closed' && !p.merged,
  }
}

function missingChecks(ctx: Ctx, head: string, required: readonly string[]): string[] {
  const s = checkSummary(ctx, head)
  return s.none ? [...required] : s.missing
}

/** The lane's new record from what was just read; `missing` null keeps what was known of this head. */
function merged(prev: LaneHealth | undefined, pr: number, r: Reading, missing: string[] | null): LaneHealth {
  const old = prev?.pr === pr ? prev : undefined
  const sameHead = old?.head === r.head
  let dirty = old?.dirty ?? null
  if (r.mergeable === 'dirty') dirty = { head: r.head, base: r.base, baseRef: r.baseRef, since: dirty?.since ?? nowSecs() }
  else if (r.mergeable !== 'unknown') dirty = null
  return {
    pr, head: r.head, headSeen: sameHead ? old.headSeen : nowSecs(), dirty,
    missing: missing ?? (sameHead ? old.missing : null), told: old?.told ?? '',
  }
}

/** Whether two SHAs, either of them maybe abbreviated, name one commit. */
const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a)

const key = (r: { head: string, base: string }) => `${r.head}:${r.base}`

const conflictText = (pr: number, r: Reading) =>
  `PR #${pr} conflicts with ${r.baseRef} (head ${r.head.slice(0, 12)}): GitHub starts no pull_request CI on it. `
  + `git fetch origin, merge origin/${r.baseRef} into the branch (never rebase, never force-push), resolve, run the checks, push`

/** The open PRs of the run's lanes, from their states. */
function openPrs(ctx: Ctx, run: unknown): { slug: string, pr: number, status: string }[] {
  return allStates(ctx, run)
    .map(([slug, st]) => ({ slug, pr: Number(st.pr), status: String(st.status ?? 'active') }))
    .filter((l) => Number.isInteger(l.pr) && l.pr > 0 && !SATISFIED.has(l.status))
}

/**
 * Read the run's open lane PRs when the last look is older than a CI poll, and tell each
 * conflicting lane that has not finished. A gh failure keeps what was known: this never fails its
 * caller's command.
 */
export async function refreshPrHealth(ctx: Ctx, run: unknown): Promise<void> {
  if (!hasPrs(ctx, run) || stopRequested(ctx, run)) return
  const lanes = openPrs(ctx, run)
  const due = () => nowSecs() - load(ctx, run).checked_at >= ciPollSecs(ctx.env)
  if (!lanes.length || !due()) return
  // Claim this poll before the slow reads, so a concurrent caller does not repeat them.
  if (!await update(ctx, run, (h) => {
    if (nowSecs() - h.checked_at < ciPollSecs(ctx.env)) return false
    h.checked_at = nowSecs()
    return true
  })) return
  const required = requiredChecks(ctx, run)
  const seen = load(ctx, run)
  const got: { slug: string, pr: number, r: Reading, missing: string[] | null }[] = []
  for (const { slug, pr } of lanes) {
    try {
      const r = readPr(ctx, pr)
      const old = seen.lanes[slug]
      const started = old?.pr === pr && old.head === r.head && old.missing?.length === 0
      const entry = { slug, pr, r, missing: null as string[] | null }
      got.push(entry) // the PR's own reading stands even when the check lookup fails
      if (r.open && required.length && !started) entry.missing = missingChecks(ctx, r.head, required)
    } catch (e) {
      if (isGhFailure(e)) continue
      if (!(e instanceof CliError)) throw e
      break // gh itself does not run or does not answer: the next poll tries again
    }
  }
  await update(ctx, run, async (h) => {
    const open = new Map(openPrs(ctx, run).map((l) => [l.slug, l]))
    for (const slug of Object.keys(h.lanes)) if (!open.has(slug)) delete h.lanes[slug]
    for (const { slug, pr, r, missing } of got) {
      const lane = open.get(slug)
      if (!lane || lane.pr !== pr) continue
      // A `ready` sent meanwhile read a newer head: this reading is older than the record.
      if (h.lanes[slug]?.head !== seen.lanes[slug]?.head) continue
      if (!r.open) {
        delete h.lanes[slug]
        continue
      }
      const next = merged(h.lanes[slug], pr, r, missing)
      if (r.mergeable === 'dirty' && next.told !== key(r) && !FINISHED.has(lane.status)) {
        await putMessage(ctx, run, slug, 'impl', 'conflict', { notes: conflictText(pr, r), head: r.head, base: r.base, by: SENDER })
        next.told = key(r)
      }
      h.lanes[slug] = next
    }
  })
}

/**
 * What a `ready` send must know: `held` sends nothing (`pr` is then recorded in the lane state, as
 * the skipped `--set` would have, so status and watch see the PR), `warning` goes with a sent one.
 */
export interface ReadyCheck { held?: Obj, pr?: number, warning?: string }

/**
 * Before a `ready` is sent: read the PR of the pushed head, after one short wait (a CI poll) when
 * GitHub has not computed mergeability or a required check has not started. A conflict holds the
 * send; anything GitHub cannot say yet, or a gh failure, lets it go.
 */
export async function checkReady(ctx: Ctx, run: unknown, lane: unknown, data: unknown, sets: Obj): Promise<ReadyCheck> {
  if (!hasPrs(ctx, run)) return {}
  const d = asObj(data)
  const slug = String(lane)
  const pr = Number(d.pr ?? sets.pr ?? 0)
  const head = String(d.head ?? sets.head ?? '')
  if (!Number.isInteger(pr) || pr <= 0 || !head) return {}
  const required = requiredChecks(ctx, run)
  let r: Reading
  let missing: string[] = []
  let current = false
  try {
    for (let again = false; ; again = true) {
      r = readPr(ctx, pr)
      // Right after a push GitHub may still show the old head: what it says is not about this one.
      current = sameSha(r.head, head)
      if (current && r.mergeable === 'dirty') break
      missing = required.length ? missingChecks(ctx, current ? r.head : head, required) : []
      if (again || (current && r.mergeable !== 'unknown' && !missing.length)) break
      await sleep(ciPollSecs(ctx.env) * 1000)
    }
  } catch (e) {
    if (!isGhFailure(e) && !(e instanceof CliError)) throw e
    return {}
  }
  const conflict = current && r.mergeable === 'dirty'
  if (current) {
    await update(ctx, run, (h) => {
      const next = merged(h.lanes[slug], pr, r, conflict || !required.length ? null : missing)
      if (conflict) next.told = key(r)
      h.lanes[slug] = next
    })
  }
  // Messages about another head than the pushed one are old news now; a held send also carries this head's itself.
  await drainMessages(ctx, run, slug, 'impl', (m) => m.kind === 'conflict' && asObj(m.data).by === SENDER
    && (conflict || !sameSha(String(asObj(m.data).head), head)))
  if (conflict) {
    const answer = join(laneDir(ctx, run, slug), 'pr-conflict.impl.md')
    return {
      pr,
      held: {
        held: true,
        reason: 'nothing was sent: the PR conflicts with its base; do what the note says, then run the same line again with the new head',
        notes: [{ n: 'conflict', text: `${conflictText(pr, r)}, then send ready again.`, answer }],
      },
    }
  }
  if (!missing.length) return {}
  return { warning: `required checks have not started on ${pyStr(head)}: ${missing.join(', ')} (check that the PR's CI runs at all)` }
}

/** The conflicting PRs and the heads with no run of a required check, by lane. */
export function prHealth(ctx: Ctx, run: unknown): { conflicts: Record<string, Conflict>, noCi: Record<string, NoCi> } {
  const conflicts: Record<string, Conflict> = {}
  const noCi: Record<string, NoCi> = {}
  if (!hasPrs(ctx, run)) return { conflicts, noCi }
  const lanes = load(ctx, run).lanes
  const required = requiredChecks(ctx, run)
  for (const { slug, pr } of openPrs(ctx, run)) {
    const l = lanes[slug]
    if (!isObj(l) || l.pr !== pr) continue
    if (l.dirty) conflicts[slug] = { pr, head: l.dirty.head, base: l.dirty.baseRef, since: l.dirty.since }
    if (required.length && l.missing?.length && nowSecs() - l.headSeen >= ctx.config.ciGraceSecs) noCi[slug] = { pr, head: l.head, missing: l.missing }
  }
  return { conflicts, noCi }
}
