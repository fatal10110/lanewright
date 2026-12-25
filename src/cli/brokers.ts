// The request queues the broker workflows serve (the old Python CLI: ask, answer-wait, answer, take, request):
// helper requests (the profile's helper types) and merge requests. A request moves from
// requests/new/ to requests/taken/ when a broker takes it; its answer is answers/<id>.md. A broker
// is alive while it touches broker-<broker>.alive (take, pause, ci-wait); the ack ledger
// requests/delivered-<broker>.json lists what the last take handed out, so ids a workflow never
// received are served again.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { TERMINAL_STATUSES } from '../shared/status.ts'
import { ID_RE, MERGE_RETRY_NOTES, NAME_RE, SLUG_RE, fullmatch } from '../shared/names.ts'
import { refuseNewWork } from './adopt.ts'
import type { Args } from './args.ts'
import { readBaseRed, refreshBaseRed, tellHeld } from './basered.ts'
import { refreshPrHealth } from './prhealth.ts'
import { CliError } from './errors.ts'
import { exists, listSorted, readJson, otherBoot, readStdin, touchAlive, writeAtomic } from './fsx.ts'
import { check, out, runDir, scratchDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { recoverableLanes, runEnded, tracksFinished } from './coord.ts'
import { allStates, asObj, isObj } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { pyJson, pyStrip, pyTruthy } from './pycompat.ts'
import { nowRounded, nowSecs, poll, sharedWait, waitSecs } from './wait.ts'

/** A broker whose alive marker is older than this is gone. */
const BROKER_STALE_SEC = 60 * 60
/** A taken request older than this is not re-run after a broker restart. */
const TAKEN_MAX_SEC = 4 * 60 * 60
/**
 * A take ends on `every planned lane is finished` only once that held for this many polls in a row
 * (each poll re-reads the request queue): a lane waiting for the owner counts as finished, and
 * `lw owner-approve` queues its merge request just before it sets the lane active.
 */
const RUN_ENDED_POLLS = 2
/**
 * For the merger's helper watch (take --helpers): a helper broker whose alive marker is older than
 * this is gone. A serving helper broker touches it every poll; the merger that ran it may have died.
 */
const HELPER_WATCH_STALE_SEC = 10 * 60

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code

/** os.replace that tolerates a source another process already moved (FileNotFoundError). */
function moveIfThere(src: string, dst: string): boolean {
  try {
    renameSync(src, dst)
    return true
  } catch (e) {
    if (errCode(e) === 'ENOENT') return false
    throw e
  }
}

/** Seconds since a file's mtime, or null when it does not exist. */
function ageSecs(p: string): number | null {
  try {
    return nowSecs() - statSync(p).mtimeMs / 1000
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null
    throw e
  }
}

/** <run>/requests/<sub>, created. */
export function reqDir(ctx: Ctx, run: unknown, sub: string): string {
  const d = join(runDir(ctx, run), 'requests', sub)
  mkdirSync(d, { recursive: true })
  return d
}

export function brokerTypes(ctx: Ctx, broker: unknown): readonly string[] {
  return broker === 'merge' ? ['merge'] : ctx.config.helperTypes as string[]
}

export const brokerOf = (reqType: unknown): string => (reqType === 'merge' ? 'merge' : 'helper')

export function brokerAlive(ctx: Ctx, run: unknown, broker: string): boolean {
  const marker = join(runDir(ctx, run), `broker-${broker}.alive`)
  const age = ageSecs(marker)
  return age !== null && age < BROKER_STALE_SEC && !otherBoot(marker)
}

/**
 * Whether a request for this broker will be served. The merger starts the helper broker on the
 * first helper request (take --helpers), so a live merger also serves helper requests.
 */
export function brokerServing(ctx: Ctx, run: unknown, broker: string): boolean {
  return brokerAlive(ctx, run, broker) || (broker === 'helper' && brokerAlive(ctx, run, 'merge'))
}

export function answerPath(ctx: Ctx, run: unknown, rid: unknown): string {
  check(rid, ID_RE, 'request id')
  return join(runDir(ctx, run), 'answers', `${rid as string}.md`)
}

function takenRecently(ctx: Ctx, run: unknown, rid: string): boolean {
  const age = ageSecs(join(reqDir(ctx, run, 'taken'), `${rid}.json`))
  return age !== null && age < TAKEN_MAX_SEC
}

async function waitAnswer(ctx: Ctx, run: unknown, rid: string, secs: unknown, broker: string, from: unknown): Promise<Obj> {
  const turn = sharedWait(ctx, run, String(from ?? rid).replace('/', '.'), secs)
  const res = await awaitAnswer(ctx, run, rid, turn.secs, broker, from)
  turn.end()
  return res.pending === true ? { ...res, ...turn.note() } : res
}

async function awaitAnswer(ctx: Ctx, run: unknown, rid: string, secs: number, broker: string, from: unknown): Promise<Obj> {
  const deadline = nowSecs() + secs
  const p = answerPath(ctx, run, rid)
  for (;;) {
    if (exists(p)) return { id: rid, answer: readFileSync(p, 'utf8') }
    if (stopRequested(ctx, run)) return { id: rid, stop: true }
    if (!brokerServing(ctx, run, broker) && !takenRecently(ctx, run, rid)) return { id: rid, error: `${broker} broker not running` }
    if (broker === 'merge' && tellHeld(ctx, run, rid, from)) return { id: rid, pending: true, held: true }
    if (nowSecs() >= deadline) return { id: rid, pending: true }
    await poll(ctx.env)
  }
}

export async function cmdAsk(a: Args, ctx: Ctx): Promise<void> {
  const allowed = [...ctx.config.helperTypes as string[], 'merge']
  if (!allowed.includes(a.type as string)) throw new CliError(`type must be one of ${allowed.join(', ')}`)
  const question = a.question !== '-' ? a.question as string : await readStdin()
  if (!pyStrip(question)) throw new CliError('empty question')
  const sender = a.sender as string
  const i = sender.indexOf('/')
  const [lane, role] = i < 0 ? [sender, ''] : [sender.slice(0, i), sender.slice(i + 1)]
  check(lane, SLUG_RE, '--from lane')
  check(role, NAME_RE, '--from role')
  const broker = brokerOf(a.type)
  if (!brokerServing(ctx, a.run, broker)) {
    out(ctx, { error: `${broker} broker not running` })
    return
  }
  const rid = `${lane}-${role}-${randomUUID().replaceAll('-', '').slice(0, 8)}`
  const req = { id: rid, type: a.type, from: sender, question, worktree: pyTruthy(a.worktree) ? a.worktree : '', ts: nowRounded() }
  writeAtomic(join(reqDir(ctx, a.run, 'new'), `${rid}.json`), pyJson(req))
  if (a.nowait) {
    out(ctx, { id: rid, pending: true })
    return
  }
  out(ctx, await waitAnswer(ctx, a.run, rid, a.wait, broker, sender))
}

export async function cmdAnswerWait(a: Args, ctx: Ctx): Promise<void> {
  const id = check(a.id, ID_RE, 'request id')
  const taken = readJson(join(reqDir(ctx, a.run, 'taken'), `${id}.json`), null)
  const req = pyTruthy(taken) ? taken : readJson(join(reqDir(ctx, a.run, 'new'), `${id}.json`), {})
  out(ctx, await waitAnswer(ctx, a.run, id, a.wait, brokerOf(asObj(req).type), asObj(req).from))
}

export async function cmdAnswer(a: Args, ctx: Ctx): Promise<void> {
  const text = a.text === null || a.text === undefined || a.text === '-' ? await readStdin() : a.text as string
  writeAtomic(answerPath(ctx, a.run, a.id), text)
  out(ctx, { id: a.id, written: true })
}

function droppedAnswer(reqType: unknown): string {
  if (reqType === 'merge') {
    return pyJson({ status: 'retry', merge_sha: '', file: '', head: '',
      notes: 'orphaned merge request dropped after a broker restart; ask again' })
  }
  return 'ERROR: this request was dropped after a broker restart. Ask again, or research inline.'
}

/** Put back requests an earlier broker instance took but never answered (it crashed or was relaunched). */
function requeueOrphans(ctx: Ctx, run: unknown, types: readonly string[]): number {
  let n = 0
  const taken = reqDir(ctx, run, 'taken')
  for (const name of listSorted(taken).filter((x) => x.endsWith('.json'))) {
    const p = join(taken, name)
    const ev = readJson(p, null)
    if (!isObj(ev) || !pyTruthy(ev) || !types.includes(ev.type as string) || exists(answerPath(ctx, run, ev.id))) continue
    const from = typeof ev.from === 'string' ? ev.from : ''
    const lane = from.split('/')[0]!
    const st = fullmatch(SLUG_RE, lane) ? asObj(readJson(join(runDir(ctx, run), 'lanes', lane, 'state.json'), {})) : {}
    const ts = typeof ev.ts === 'number' ? ev.ts : 0
    // A request held for a red base is as old as the base is red.
    const held = readBaseRed(ctx, run)?.waiting.includes(lane) ?? false
    if ((!held && nowSecs() - ts > TAKEN_MAX_SEC) || TERMINAL_STATUSES.has(st.status as string)) {
      // Too old to re-run, or its lane had ended. Close it with an answer so a requester that is
      // still (or again) waiting on this id asks afresh instead of waiting forever.
      writeAtomic(answerPath(ctx, run, ev.id), droppedAnswer(ev.type))
      continue
    }
    if (moveIfThere(p, join(reqDir(ctx, run, 'new'), name))) n++
  }
  return n
}

const deliveryLedger = (ctx: Ctx, run: unknown, broker: unknown) => join(runDir(ctx, run), 'requests', `delivered-${broker as string}.json`)

/** Move an unanswered taken request back to new/, if it is still taken. */
function requeueId(ctx: Ctx, run: unknown, rid: string): boolean {
  return moveIfThere(join(reqDir(ctx, run, 'taken'), `${rid}.json`), join(reqDir(ctx, run, 'new'), `${rid}.json`))
}

/** Whether this taken request's lane waits for a green base (the ci gate recorded it). */
function waitsForBase(ctx: Ctx, run: unknown, rid: string): boolean {
  const from = asObj(readJson(join(reqDir(ctx, run, 'taken'), `${rid}.json`), null)).from
  return readBaseRed(ctx, run)?.waiting.includes(String(from).split('/')[0]!) ?? false
}

/**
 * Put back requests a take delivered that the workflow says it never received. A poller agent can
 * run `take`, receive events and still report none (a merge request then sits taken and unanswered
 * while its lane waits). The workflow passes the ids it did receive with --ack; every other id an
 * earlier take delivered, and that has no answer yet, goes back to new/ so this take serves it again.
 * A received merge request with no answer gets a retry answer, unless its lane waits for a green base
 * or the workflow asks for it again (retaken): the merger is serial, so no merge agent is working on it
 * when it takes again. The requester's cap on merge requests bounds the retries.
 */
function requeueUnacked(ctx: Ctx, run: unknown, broker: unknown, acked: ReadonlySet<string>, retaken: ReadonlySet<string>): number {
  const ledger = deliveryLedger(ctx, run, broker)
  let n = 0
  const ids = readJson(ledger, [])
  for (const rid of Array.isArray(ids) ? ids : []) {
    if (!fullmatch(ID_RE, rid) || exists(answerPath(ctx, run, rid))) continue
    if (acked.has(rid)) {
      // The merge agent's base_red alone does not hold a request: the ci gate must have recorded the wait.
      // Served again, the same agent would answer the same way without end.
      if (broker === 'merge' && !retaken.has(rid) && exists(join(reqDir(ctx, run, 'taken'), `${rid}.json`)) && !waitsForBase(ctx, run, rid)) {
        writeAtomic(answerPath(ctx, run, rid), pyJson({ status: 'retry', merge_sha: '', file: '', head: '', notes: MERGE_RETRY_NOTES[0] }))
      }
      continue
    }
    if (requeueId(ctx, run, rid)) n++
  }
  writeAtomic(ledger, '[]')
  return n
}

const idList = (v: unknown): string[] => String(v ?? '').split(',').filter((x) => x && x !== '-')

function helperBrokerGone(ctx: Ctx, run: unknown): boolean {
  const marker = join(runDir(ctx, run), 'broker-helper.alive')
  const age = ageSecs(marker)
  return age === null || age >= HELPER_WATCH_STALE_SEC || otherBoot(marker)
}

/** A request of these types taken recently and not answered: a helper request's broker died with it, or a merge is in flight. */
function helperOrphaned(ctx: Ctx, run: unknown, types: readonly string[]): boolean {
  const taken = reqDir(ctx, run, 'taken')
  return listSorted(taken).filter((x) => x.endsWith('.json')).some((name) => {
    const rid = name.slice(0, -5)
    const ev = readJson(join(taken, name), null)
    return fullmatch(ID_RE, rid) && isObj(ev) && types.includes(ev.type as string) && !exists(answerPath(ctx, run, rid)) && takenRecently(ctx, run, rid)
  })
}

/** <run>/broker-<broker>.retired: why a broker ended on its own; a relaunched broker's take --requeue clears it. */
export const retiredPath = (ctx: Ctx, run: unknown, broker: string): string => join(runDir(ctx, run), `broker-${broker}.retired`)

export async function cmdRetire(a: Args, ctx: Ctx): Promise<void> {
  const broker = a.broker as string
  writeAtomic(retiredPath(ctx, a.run, broker), pyJson({ reason: a.reason as string, at: nowRounded() }))
  out(ctx, { retired: broker, reason: a.reason })
}

export async function cmdTake(a: Args, ctx: Ctx): Promise<void> {
  const tracks = String(a.tracks ?? '').split(',').filter((t) => t)
  const types = brokerTypes(ctx, a.broker)
  const ledger = deliveryLedger(ctx, a.run, a.broker)
  let requeued = 0
  if (a.requeue) {
    refuseNewWork(ctx, a.run)
    // A new broker instance re-serves every unanswered request, so earlier deliveries are moot.
    requeued = requeueOrphans(ctx, a.run, types)
    writeAtomic(ledger, '[]')
    rmSync(retiredPath(ctx, a.run, a.broker as string), { force: true })
  } else if (a.ack !== null && a.ack !== undefined) {
    requeued = requeueUnacked(ctx, a.run, a.broker, new Set(idList(a.ack)), new Set(idList(a.requeue_ids)))
  }
  // Requests the workflow received but could not answer (its deliver agent failed): served again.
  for (const rid of idList(a.requeue_ids)) {
    if (fullmatch(ID_RE, rid) && !exists(answerPath(ctx, a.run, rid)) && requeueId(ctx, a.run, rid)) requeued++
  }
  // --helpers (the merge broker only): also watch for helper requests nobody serves yet.
  const helperTypes = a.helpers && a.broker === 'merge' ? brokerTypes(ctx, 'helper') : []
  const alive = join(runDir(ctx, a.run), `broker-${a.broker as string}.alive`)
  const deadline = nowSecs() + waitSecs(a.wait)
  let endedPolls = 0
  for (;;) {
    touchAlive(alive)
    const events: Obj[] = []
    let helperWaits = false
    // A base that is green again queues the merge requests held for it, and a lane whose PR now
    // conflicts (a sibling landed, or it was pushed that way) is told at once.
    if (a.broker === 'merge') {
      await refreshBaseRed(ctx, a.run)
      await refreshPrHealth(ctx, a.run)
    }
    const fresh = reqDir(ctx, a.run, 'new')
    for (const name of listSorted(fresh).filter((x) => x.endsWith('.json'))) {
      const p = join(fresh, name)
      const ev = readJson(p, null)
      if (!isObj(ev) || !pyTruthy(ev)) continue
      if (!types.includes(ev.type as string)) {
        if (helperTypes.includes(ev.type as string)) helperWaits = true
        continue
      }
      // Another broker of this kind may have taken it first.
      if (!moveIfThere(p, join(reqDir(ctx, a.run, 'taken'), basename(p)))) continue
      // The agent that serves it has no lw worktree step: its scratch directory is made here.
      const lane = String(ev.from).split('/')[0]!
      if (fullmatch(SLUG_RE, lane)) scratchDir(ctx, a.run, lane, a.broker === 'merge' ? 'merge' : String(ev.id))
      events.push({ id: ev.id, type: ev.type, from: ev.from, worktree: Object.hasOwn(ev, 'worktree') ? ev.worktree : '', question: ev.question })
    }
    if (events.length) {
      const prev = readJson(ledger, [])
      writeAtomic(ledger, pyJson([...(Array.isArray(prev) ? prev : []), ...events.map((e) => e.id)]))
      out(ctx, { events, timeout: false, stop: false, requeued })
      return
    }
    // The merger starts the helper broker on the first helper request that no helper broker serves,
    // or for a helper request a gone helper broker took and never answered (its first take re-serves it).
    if (helperTypes.length && helperBrokerGone(ctx, a.run) && (helperWaits || helperOrphaned(ctx, a.run, helperTypes))) {
      out(ctx, { events: [], timeout: false, stop: false, helpers: true })
      return
    }
    // The run is over when its workers finished or every planned lane is finished (what lw watch calls
    // ended): a worker whose finish step never ran must not keep the merger polling. A merge request
    // taken and not answered yet is a merge in flight; a stop ends the broker, so it no longer counts
    // as alive (an owner approval after it relaunches a merger).
    // A skipped lane whose deps have landed since is not over while a listed worker still runs: its
    // next claim starts it, and the lane will ask for its merge (#136). A worker that never finishes
    // (killed) is relaunched with the same epoch and claims it then.
    const states = new Map(allStates(ctx, a.run))
    const recovering = () => tracks.length > 0 && !tracksFinished(ctx, a.run, a.epoch, tracks) && recoverableLanes(ctx, a.run, states).length > 0
    endedPolls = runEnded(ctx, a.run, states) && !recovering() && !helperOrphaned(ctx, a.run, ['merge']) ? endedPolls + 1 : 0
    if (stopRequested(ctx, a.run)) {
      out(ctx, { events: [], timeout: false, stop: true })
      return
    }
    if ((tracks.length && tracksFinished(ctx, a.run, a.epoch, tracks)) || endedPolls >= RUN_ENDED_POLLS) {
      rmSync(alive, { force: true })
      out(ctx, { events: [], timeout: false, stop: true })
      return
    }
    if (nowSecs() >= deadline) {
      // A call too short for two polls (a long LW_POLL, the engine's short confirm wait) still stops when
      // the ended state held on every poll it made: otherwise a stop that needs confirming never ends.
      if (endedPolls >= 1) {
        rmSync(alive, { force: true })
        out(ctx, { events: [], timeout: false, stop: true })
        return
      }
      out(ctx, { events: [], timeout: true, stop: false })
      return
    }
    await poll(ctx.env)
  }
}

export async function cmdRequest(a: Args, ctx: Ctx): Promise<void> {
  const id = check(a.id, ID_RE, 'request id')
  let p = join(reqDir(ctx, a.run, 'taken'), `${id}.json`)
  if (!exists(p)) p = join(reqDir(ctx, a.run, 'new'), `${id}.json`)
  out(ctx, readJson(p, { error: 'no such request' }))
}
