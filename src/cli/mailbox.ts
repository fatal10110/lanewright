// Lane mailboxes and lane state (the old Python CLI: send, recv, drain, state, status): an implementation agent
// and a review agent hand off through numbered message files in <run>/lanes/<lane>/box/<box>/.
//
// `.seq` is the authority for sequence numbers, read and written under the box's `.seq` lock:
// `drain` renames messages to `.drained`, so allocating by file existence would reuse numbers.
// Locks nest in one order only: `.seq` -> `.state` (send --set), as `.claim` -> `.state` in claims.
import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { NAME_RE, SLUG_RE } from '../shared/names.ts'
import { FINISHED, SATISFIED, TERMINAL_STATUSES } from '../shared/status.ts'
import type { Args } from './args.ts'
import { readBaseRed } from './basered.ts'
import { CliError } from './errors.ts'
import { exists, globSorted, listSorted, readJson, readStdin, writeAtomic } from './fsx.ts'
import { logStateChange } from './metrics.ts'
import { check, laneDir, out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { stopLaneJobs } from './jobstop.ts'
import { addedUnclaimed } from './planadd.ts'
import { blockerStatus, boundTouched, outsideTouches, planLanes, runPlan } from './plan.ts'
import { staleEngine } from './baked.ts'
import { parseData, parseSets, pyEq, pyGet, pyJson, pySortKeys, pyStr, pyTruthy } from './pycompat.ts'
import { checkReady, prHealth, refreshPrHealth } from './prhealth.ts'
import { LockBudget, nowRounded, nowSecs, poll, sharedWait, waitSecs } from './wait.ts'

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
/** `x or {}` for a value read from JSON that should be an object. */
export const asObj = (v: unknown): Obj => (isObj(v) ? v : {})

/** dict.update: own data properties, so a `__proto__` key is a key, as in Python. */
export function setKeys(target: Obj, changes: Obj): Obj {
  for (const [k, v] of Object.entries(changes)) {
    Object.defineProperty(target, k, { value: v, enumerable: true, writable: true, configurable: true })
  }
  return target
}

/** <lane dir>/box/<box>, created. */
export function boxDir(ctx: Ctx, run: unknown, lane: unknown, box: unknown): string {
  check(box, NAME_RE, 'box name')
  const d = join(laneDir(ctx, run, lane), 'box', box as string)
  mkdirSync(d, { recursive: true })
  return d
}

/** The keys a merged lane keeps: only a write that records merged again (lw landed) changes them. */
const MERGED_KEYS = ['status', 'merge_sha', 'pr']

/** Merge `changes` into a lane's state.json under its `.state` lock; returns the new state. A
 * change of status without new notes clears the old ones. A merged lane stays merged: a write that
 * would move it off merged keeps its status, merge_sha and pr, and the returned state lists the
 * dropped values under `kept_merged` (not saved). */
export async function updateState(ctx: Ctx, run: unknown, lane: unknown, changes: Obj, budget: LockBudget): Promise<Obj> {
  const ld = laneDir(ctx, run, lane)
  const file = join(ld, 'state.json')
  const endsLane = Object.hasOwn(changes, 'status') && TERMINAL_STATUSES.has(String(changes.status))
  const state = await budget.with(join(ld, '.state.lock'), () => {
    const st = readJson(file, { lane })
    if (!isObj(st)) throw new CliError(`${file}: the lane state must be a JSON object`)
    let kept: Obj | null = null
    if (st.status === 'merged' && changes.status !== 'merged') {
      // A rerun's no_change or a stale final must not undo a landed lane (and lose its merge_sha and pr).
      changes = { ...changes }
      for (const k of MERGED_KEYS) {
        if (!Object.hasOwn(changes, k)) continue
        if (!pyEq(changes[k], st[k])) (kept ??= {})[k] = changes[k]
        delete changes[k]
      }
    }
    // A status change drops the notes of the old status ("deps did not land: ..." on a lane that
    // runs after all), unless the same update sets new ones.
    if (Object.hasOwn(changes, 'status') && !Object.hasOwn(changes, 'notes') && changes.status !== st.status) delete st.notes
    const before = { ...st }
    setKeys(st, changes)
    logStateChange(ctx, run, lane, changes, before)
    st.updated = nowRounded()
    writeAtomic(file, pyJson(pySortKeys(st), 1))
    return kept ? { ...st, kept_merged: kept } : st
  })
  // A lane that ended collects no job: end what it left running (outside the lock, it can take seconds).
  if (endsLane) await stopLaneJobs(ctx, run, lane)
  return state
}

const seqName = (seq: unknown) => `${String(seq).padStart(6, '0')}.json`

/** The box's message files (`[0-9]*.json`), in order. */
function messageFiles(bd: string): string[] {
  return listSorted(bd).filter((n) => /^[0-9].*\.json$/s.test(n)).map((n) => join(bd, n))
}

function pendingMessages(bd: string, after: unknown): Obj[] {
  const res: Obj[] = []
  for (const p of messageFiles(bd)) {
    const m = readJson(p, null)
    if (isObj(m) && pyTruthy(m) && (m.seq as number) > (after as number)) res.push(m)
  }
  return res
}

/** The `kept_merged` part of an updateState result, with a note, for a command's output. */
function keptMerged(st: Obj, lane: unknown): Obj {
  return isObj(st.kept_merged) ? { kept_merged: st.kept_merged, warning: `lane ${pyStr(lane)} is merged: it keeps its status, merge_sha and pr` } : {}
}

/** Append a message to a box, under its `.seq.lock` (the caller holds it); returns its seq. */
function appendMessage(bd: string, kind: unknown, data: unknown): number {
  const seq = Number(readJson(join(bd, '.seq'), 0)) + 1
  writeAtomic(join(bd, seqName(seq)), pyJson({ seq, kind, data, ts: nowRounded() }))
  writeAtomic(join(bd, '.seq'), String(seq))
  return seq
}

/** Append a message to a lane's box, under its `.seq.lock`; returns its seq. */
export async function putMessage(ctx: Ctx, run: unknown, lane: unknown, box: string, kind: string, data: Obj): Promise<number> {
  const bd = boxDir(ctx, run, lane, box)
  return new LockBudget().with(join(bd, '.seq.lock'), () => appendMessage(bd, kind, data))
}

/** Retire the box's unread messages that match (renamed to .drained). Creates nothing. */
export async function drainMessages(ctx: Ctx, run: unknown, lane: unknown, box: string, match: (m: Obj) => boolean): Promise<void> {
  const bd = join(laneDir(ctx, run, lane), 'box', box)
  if (!exists(bd)) return
  await new LockBudget().with(join(bd, '.seq.lock'), () => {
    for (const m of pendingMessages(bd, readJson(join(bd, '.cursor'), 0)).filter(match)) {
      const p = join(bd, seqName(m.seq))
      renameSync(p, p.replace(/\.json$/, '.drained'))
    }
  })
}

/** The boxes an operator note is delivered to. */
const NOTE_BOXES = ['impl', 'review'] as const

/** A box's note messages nobody has read (its cursor is behind them). Creates nothing. */
function unreadNotes(ld: string, box: string): Obj[] {
  const bd = join(ld, 'box', box)
  if (!exists(bd)) return []
  return pendingMessages(bd, readJson(join(bd, '.cursor'), 0)).filter((m) => m.kind === 'note')
}

/** Take the implementation box's unread notes (they count as read); the other messages stay queued. */
async function takeNotes(ctx: Ctx, run: unknown, lane: unknown, budget: LockBudget): Promise<Obj[]> {
  const ld = laneDir(ctx, run, lane)
  // No box is created for a lane that has no note. Under the box's lock, so a drain cannot take one too.
  if (!unreadNotes(ld, 'impl').length) return []
  const bd = join(ld, 'box', 'impl')
  return budget.with(join(bd, '.seq.lock'), () => unreadNotes(ld, 'impl').map((m) => {
    const p = join(bd, seqName(m.seq))
    renameSync(p, p.replace(/\.json$/, '.drained'))
    return asObj(m.data)
  }))
}

/**
 * A message of the session that runs the run to a lane's implementation and review agents, kept as
 * notes/<n>.json in the lane directory; each agent writes its answer to notes/<n>.<box>.md.
 * --wake marks the implementation box's copy: a watcher's `recv --peek` returns it, so a lane only a
 * watcher holds starts an implementation agent for it.
 * Refused for a lane the run does not have, or one that finished (no agent will read it).
 */
export async function cmdNote(a: Args, ctx: Ctx): Promise<void> {
  const given = [a.text, a.file].filter((v) => v !== null && v !== undefined)
  if (given.length !== 1) throw new CliError('note needs exactly one of --text and --file')
  let text = a.text as string
  if (a.file !== null && a.file !== undefined) {
    const file = resolve(ctx.cwd, String(a.file))
    if (!exists(file)) throw new CliError(`no such note file: ${file}`)
    text = readFileSync(file, 'utf8')
  }
  if (!text.trim()) throw new CliError('the note is empty')
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const inPlan = planLanes(runPlan(ctx, a.run)).filter(isObj).some((l) => l.slug === slug)
  if (!inPlan && !exists(join(runDir(ctx, a.run), 'lanes', slug))) throw new CliError(`run ${pyStr(a.run)} has no lane ${slug}`)
  const ld = laneDir(ctx, a.run, slug)
  const status = asObj(readJson(join(ld, 'state.json'), {})).status
  if (FINISHED.has(status as string)) throw new CliError(`lane ${slug} is finished (${pyStr(status)}): no agent of it will read a note`)
  const budget = new LockBudget()
  const nd = join(ld, 'notes')
  mkdirSync(nd, { recursive: true })
  const n = await budget.with(join(nd, '.lock'), () => {
    const next = globSorted(nd, '*.json').length + 1
    writeAtomic(join(nd, `${next}.json`), pyJson({ n: next, text, ts: nowRounded() }))
    return next
  })
  for (const box of NOTE_BOXES) {
    const bd = boxDir(ctx, a.run, slug, box)
    await budget.with(join(bd, '.seq.lock'), () => appendMessage(bd, 'note', { n, text, answer: join(nd, `${n}.${box}.md`), ...(a.wake && box === 'impl' ? { wake: true } : {}) }))
  }
  out(ctx, { note: n, lane: slug, file: join(nd, `${n}.json`) })
}

export async function cmdSend(a: Args, ctx: Ctx): Promise<void> {
  const budget = new LockBudget()
  const bd = boxDir(ctx, a.run, a.lane, a.box)
  const data = await parseData(a.data as string | null, () => readStdin())
  // A ready waits for the implementation agent's unread notes: it gets them instead, and sends again.
  if (a.box === 'review' && a.kind === 'ready') {
    const notes = await takeNotes(ctx, a.run, a.lane, budget)
    if (notes.length) {
      out(ctx, { held: true, reason: 'nothing was sent: handle these operator notes, then run the same line again', notes })
      return
    }
  }
  // A ready for a conflicting PR is held too: the reviewer would review a head that runs no CI.
  const pr = a.box === 'review' && a.kind === 'ready' ? await checkReady(ctx, a.run, a.lane, data, parseSets(a.set as string[] | null)) : {}
  if (pr.held) {
    await updateState(ctx, a.run, a.lane, { pr: pr.pr }, budget)
    out(ctx, pr.held)
    return
  }
  let seq = 0
  const skipped = await budget.with(join(bd, '.seq.lock'), async () => {
    if (a.once) {
      // The box's newest message is already of this kind (e.g. the reviewer sent its own final):
      // sending another would leave a stale duplicate for a later run to read. A note is no answer
      // of the lane, so it does not count as the newest.
      const last = messageFiles(bd).map((p) => asObj(readJson(p, {})).kind).filter((k) => k !== 'note')
      if (last.length && last[last.length - 1] === a.kind) {
        const sets = parseSets(a.set as string[] | null)
        const kept = Object.keys(sets).length ? keptMerged(await updateState(ctx, a.run, a.lane, sets, budget), a.lane) : {}
        out(ctx, { skipped: true, reason: `the newest message is already a ${pyStr(a.kind)}`, ...kept })
        return true
      }
    }
    seq = appendMessage(bd, a.kind, data)
    return false
  })
  if (skipped) return
  const sets = parseSets(a.set as string[] | null)
  const kept = Object.keys(sets).length ? keptMerged(await updateState(ctx, a.run, a.lane, sets, budget), a.lane) : {}
  out(ctx, { seq, ...(pr.warning ? { warning: pr.warning } : {}), ...kept })
}

export async function cmdRecv(a: Args, ctx: Ctx): Promise<void> {
  const bd = boxDir(ctx, a.run, a.lane, a.box)
  const cursorFile = join(bd, '.cursor')
  const explicit = a.after !== null && a.after !== undefined
  // --peek is the mailbox watchers' wait, one command per response: outside the shared budget, so a
  // watcher run again right away still waits.
  const turn = a.peek
    ? { secs: waitSecs(a.wait), end: () => {}, note: () => ({}) }
    : sharedWait(ctx, a.run, `${String(a.lane)}.${String(a.box)}`, a.wait)
  const deadline = nowSecs() + turn.secs
  const done = (res: Obj) => {
    turn.end()
    out(ctx, res)
  }
  for (;;) {
    const after = explicit ? a.after : readJson(cursorFile, 0)
    // A note wakes no watcher, unless sent with --wake: it waits for the next recv of the agent it is for.
    const msgs = pendingMessages(bd, after).filter((x) => !a.peek || x.kind !== 'note' || asObj(x.data).wake === true)
    if (msgs.length) {
      if (!explicit && !a.peek) writeAtomic(cursorFile, String(msgs[msgs.length - 1]!.seq))
      done({ messages: msgs, timeout: false })
      return
    }
    if (stopRequested(ctx, a.run)) {
      done({ messages: [], timeout: false, stop: true })
      return
    }
    if (nowSecs() >= deadline) {
      done({ messages: [], timeout: true, ...turn.note() })
      return
    }
    await poll(ctx.env)
  }
}

/**
 * Discard unconsumed messages: all of them, or only the given kinds (leaving the rest queued).
 * --history also retires messages of those kinds that were already read, so `send --once` no
 * longer takes an earlier run's final for a duplicate of the next one.
 */
export async function cmdDrain(a: Args, ctx: Ctx): Promise<void> {
  const bd = boxDir(ctx, a.run, a.lane, a.box)
  const kinds = new Set(String(a.kinds ?? '').split(',').filter((k) => k))
  const after = a.history ? 0 : readJson(join(bd, '.cursor'), 0)
  let n = 0
  for (const m of pendingMessages(bd, after)) {
    if (!kinds.size || kinds.has(m.kind as string)) {
      const p = join(bd, seqName(m.seq))
      renameSync(p, p.replace(/\.json$/, '.drained'))
      n++
    }
  }
  out(ctx, { drained: n })
}

export async function cmdState(a: Args, ctx: Ctx): Promise<void> {
  const sets = parseSets(a.set as string[] | null)
  if (Object.keys(sets).length) {
    const st = await updateState(ctx, a.run, a.lane, sets, new LockBudget())
    // The printed state carries `touched` as a count (the list stays in state.json and in a plain lw state).
    const l = planLanes(runPlan(ctx, a.run)).filter(isObj).find((x) => x.slug === a.lane)
    out(ctx, { ...boundTouched(l, st), ...keptMerged(st, a.lane) })
  }
  else out(ctx, readJson(join(laneDir(ctx, a.run, a.lane), 'state.json'), { lane: a.lane }))
}

/** Every lane's saved state, in slug order: [slug, state] pairs (slugs may look numeric). */
export function allStates(ctx: Ctx, run: unknown): [string, Obj][] {
  const res: [string, Obj][] = []
  for (const sd of globSorted(join(runDir(ctx, run), 'lanes'), '*/state.json')) {
    const st = readJson(sd, null)
    if (pyTruthy(st)) res.push([basename(dirname(sd)), asObj(st)])
  }
  return res
}

/** The lanes whose implementation agent recorded that it had no advisor tool (lw state --set advisor=unavailable). */
export function advisorUnavailable(states: ReadonlyArray<[string, Obj]>): string[] {
  return states.filter(([, v]) => v.advisor === 'unavailable').map(([k]) => k)
}

/**
 * A lane no worker ever claimed: its state holds only what lw claim records for a lane that waits
 * on an overlap (waits_on). It is not under way, so it has no status line (and no previous state).
 */
export function unclaimed(st: Obj): boolean {
  return Object.keys(st).every((k) => k === 'lane' || k === 'updated' || k === 'waits_on')
}

/** The status lines of the lanes that began (claimed at least once). */
export function statusLines(states: ReadonlyArray<[string, Obj]>): string[] {
  return states.filter(([, v]) => !unclaimed(v)).map(([k, v]) => statusLine(k, v))
}

/** slug|status|stage|pr|round, the compact line agents read. */
export function statusLine(slug: string, st: Obj): string {
  return [slug, pyGet(st, 'status', 'active'), pyGet(st, 'stage', ''), pyGet(st, 'pr', ''), pyGet(st, 'round', '')]
    .map((x) => (x === null || x === undefined ? '' : pyStr(x)))
    .join('|')
}

/**
 * Every lane's status line; with a plan, also the lane each unfinished lane waits on (an overlap
 * with a running lane or an open PR, recorded by lw claim) and the paths a lane changed outside its
 * declared touches (recorded by lw touched). advisor_unavailable: how many lanes recorded that they
 * had no advisor tool. base_red: the base branch is red (basered.ts). conflicts, no_ci: open PRs
 * that conflict or whose head started no required check (prhealth.ts). added_unclaimed: lanes added
 * with lw plan add that no worker has claimed (planadd.ts).
 */
export async function cmdStatus(a: Args, ctx: Ctx): Promise<void> {
  await refreshPrHealth(ctx, a.run)
  const states = allStates(ctx, a.run)
  const res: Obj = { lines: statusLines(states) }
  const by = new Map(planLanes(runPlan(ctx, a.run)).filter(isObj).map((l) => [l.slug, l]))
  const stateOf = new Map(states)
  const waitsOn: Obj = {}
  const outside: Obj = {}
  for (const [slug, st] of states) {
    const w = asObj(st.waits_on)
    const blocker = String(w.lane ?? '')
    if (blocker && !FINISHED.has(st.status as string) && !SATISFIED.has(blockerStatus(ctx, a.run, stateOf, blocker))) {
      waitsOn[slug] = `${blocker}: ${pyStr(w.why ?? '')}`
    }
    const l = by.get(slug)
    const paths = l ? outsideTouches(l, st) : []
    if (paths.length) outside[slug] = paths
  }
  if (Object.keys(waitsOn).length) res.waits_on = waitsOn
  if (Object.keys(outside).length) res.outside_touches = outside
  const noAdvisor = advisorUnavailable(states).length
  if (noAdvisor) res.advisor_unavailable = noAdvisor
  // A broker that ended on its own (lw retire) and has not been relaunched: its reason, by broker.
  const retired: Obj = {}
  for (const f of globSorted(runDir(ctx, a.run), 'broker-*.retired')) {
    retired[basename(f).slice('broker-'.length, -'.retired'.length)] = pyGet(asObj(readJson(f, {})), 'reason', '')
  }
  if (Object.keys(retired).length) res.retired_brokers = retired
  const unread: Obj = {}
  for (const nd of globSorted(join(runDir(ctx, a.run), 'lanes'), '*/notes')) {
    const ld = dirname(nd)
    const boxes = new Map<unknown, string[]>()
    for (const box of NOTE_BOXES) {
      for (const msg of unreadNotes(ld, box)) {
        const n = asObj(msg.data).n
        boxes.set(n, [...(boxes.get(n) ?? []), box])
      }
    }
    if (boxes.size) unread[basename(ld)] = [...boxes].map(([n, b]) => `note ${pyStr(n)} (${b.join(', ')})`)
  }
  if (Object.keys(unread).length) res.unread_notes = unread
  const red = readBaseRed(ctx, a.run)
  if (red) res.base_red = { base: red.base, commit: red.sha, checks: red.checks, waiting: red.waiting }
  const health = prHealth(ctx, a.run)
  const conflicts = Object.entries(health.conflicts).map(([slug, { since: _, ...c }]) => [slug, c])
  if (conflicts.length) res.conflicts = Object.fromEntries(conflicts)
  if (Object.keys(health.noCi).length) res.no_ci = health.noCi
  const added = addedUnclaimed(ctx, a.run, states)
  if (added) res.added_unclaimed = added
  const stale = staleEngine(ctx, a.run)
  if (stale) res.stale_engine = stale
  out(ctx, res)
}
