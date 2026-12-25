// lw watch: block until something in a run changed that its driver should hear about, print it as one
// JSON object and exit. The Workflow tool tells its caller only when the whole workflow ends; a
// watcher run in the background wakes the caller for each lane that ended, opened its first PR or
// waits on an unmerged holder. A cursor (<run>/watch.json) remembers what was reported, so the
// next call reports only what is new.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MERGE_RETRY_NOTES } from '../shared/names.ts'
import { FINISHED, SATISFIED } from '../shared/status.ts'
import type { Args } from './args.ts'
import { readBaseRed } from './basered.ts'
import { readJson, writeAtomic } from './fsx.ts'
import { out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { runEnded } from './coord.ts'
import { addedUnclaimed } from './planadd.ts'
import { prHealth, refreshPrHealth } from './prhealth.ts'
import { blockerStatus } from './plan.ts'
import { advisorUnavailable, allStates, asObj, unclaimed } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { pyGet, pyJson, pySortKeys, pyStr } from './pycompat.ts'
import { LockBudget, nowSecs, poll, waitSecs } from './wait.ts'

/** The statuses of a lane that is under way: not a change worth waking the driver for. */
const RUNNING = new Set(['active', 'claimed'])

/** What the cursor remembers of one lane. */
interface Seen { status: string, pr: string, waits: string, retries: string }

/** A merge request answered retry: no answer from its merge agent, a failed one, or a lane definition not read from the stored plan. */
interface Retry { id: string, notes: string }

const str = (v: unknown): string => (v === null || v === undefined ? '' : pyStr(v))

/** One lane's state as the watcher compares it; `waits` is what lw status prints for it ('' when none). */
function snapshot(ctx: Ctx, run: unknown, st: Obj, stateOf: ReadonlyMap<string, Obj>, retries: readonly Retry[]): Seen {
  const w = asObj(st.waits_on)
  const blocker = str(w.lane)
  const waiting = blocker && !FINISHED.has(st.status as string) && !SATISFIED.has(blockerStatus(ctx, run, stateOf, blocker))
  return {
    status: unclaimed(st) ? '' : str(pyGet(st, 'status', 'active')),
    pr: str(st.pr),
    waits: waiting ? `${blocker}: ${str(w.why)}` : '',
    retries: retries.map((r) => r.id).join(','),
  }
}

/** The merge requests of a run answered retry with one of MERGE_RETRY_NOTES, by lane. */
function mergeRetries(ctx: Ctx, run: unknown): Map<string, Retry[]> {
  const by = new Map<string, Retry[]>()
  const run_ = runDir(ctx, run)
  const dir = join(run_, 'answers')
  if (!existsSync(dir)) return by
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.md')) continue
    const id = f.slice(0, -3)
    let notes = ''
    try {
      const a = asObj(JSON.parse(readFileSync(join(dir, f), 'utf8')))
      if (a.status !== 'retry' || !(MERGE_RETRY_NOTES as readonly unknown[]).includes(a.notes)) continue
      notes = a.notes as string
    } catch { continue }
    const req = asObj(readJson(join(run_, 'requests', 'taken', `${id}.json`), {}))
    const lane = str(req.from).split('/')[0]
    if (!lane) continue
    by.set(lane, [...(by.get(lane) ?? []), { id, notes }])
  }
  return by
}

/** The changes since the cursor, and the cursor to store once they are reported. */
function diff(ctx: Ctx, run: unknown, states: ReadonlyArray<[string, Obj]>, cursor: Obj, retries: ReadonlyMap<string, readonly Retry[]>): { changes: Obj[], next: Obj } {
  const stateOf = new Map(states)
  const changes: Obj[] = []
  const next: Obj = {}
  for (const [slug, st] of states) {
    const laneRetries = retries.get(slug) ?? []
    const now = snapshot(ctx, run, st, stateOf, laneRetries)
    const was = asObj(cursor[slug])
    // A cursor from before this event has no `retries`: its answers are history, not news.
    const known = typeof was.retries === 'string' ? was.retries.split(',') : laneRetries.map((r) => r.id)
    const fresh = laneRetries.filter((r) => !known.includes(r.id))
    next[slug] = now
    let event = ''
    if (now.status && !RUNNING.has(now.status) && now.status !== was.status) event = 'status'
    else if (now.status && RUNNING.has(now.status) && now.pr && now.pr !== was.pr) event = 'pr'
    else if (now.waits && now.waits !== was.waits) event = 'waiting'
    else if (fresh.length) event = 'merge_retry'
    if (!event) continue
    const c: Obj = { lane: slug, event, status: now.status || 'pending' }
    for (const k of ['stage', 'pr', 'round']) if (st[k] !== undefined && st[k] !== null && st[k] !== '') c[k] = st[k]
    if (now.waits) c.waits_on = now.waits
    if (event === 'status' && st.notes) c.notes = st.notes
    if (event === 'merge_retry') Object.assign(c, fresh[fresh.length - 1])
    changes.push(c)
  }
  return { changes, next }
}

/**
 * Wait up to --wait seconds for a lane to reach a status other than active/claimed, an active lane to
 * get its first PR, a lane to wait on an unmerged holder (lw status's waits_on), a merge request answered retry because
 * its merge agent did not answer or failed, or the lane definition was not read from the stored plan (event merge_retry; an active lane's status does not change), the base branch
 * to turn red (event base_red, once per spell, no lane), a lane to record that it has no advisor tool
 * (event advisor_unavailable, once per run), an open PR to conflict (event conflict, once per spell) or
 * its head to have no run of a required check (event no_ci, once per head), added lanes that no
 * worker is left to claim (event added_unclaimed), or the run to end;
 * print {changes, ended, timeout} once. The first call reports every lane already past active.
 */
export async function cmdWatch(a: Args, ctx: Ctx): Promise<void> {
  const cursorFile = join(runDir(ctx, a.run), 'watch.json')
  const budget = new LockBudget(a.wait as number)
  const deadline = nowSecs() + waitSecs(a.wait)
  for (;;) {
    // gh calls stay outside the watch lock.
    await refreshPrHealth(ctx, a.run)
    const found = await budget.with(join(runDir(ctx, a.run), 'watch.lock'), () => {
      const states = allStates(ctx, a.run)
      const cursor = asObj(readJson(cursorFile, {}))
      const { changes, next } = diff(ctx, a.run, states, cursor, mergeRetries(ctx, a.run))
      // One event for the run per red spell (no lane slug can hold the cursor key's '@').
      const red = readBaseRed(ctx, a.run)
      if (red) {
        next['@base_red'] = red.since
        if (cursor['@base_red'] !== red.since) changes.unshift({ event: 'base_red', base: red.base, commit: red.sha, checks: red.checks, waiting: red.waiting })
      }
      // A conflict once per spell, missing CI once per head; a PR that recovered drops out of the
      // cursor, so the next time is reported again.
      const health = prHealth(ctx, a.run)
      const status = (slug: string) => str(pyGet(new Map(states).get(slug) ?? {}, 'status', 'active'))
      const spells: Array<[string, string, Obj]> = [
        ...Object.entries(health.conflicts).map(([slug, { since, ...c }]): [string, string, Obj] => [`@conflict:${slug}`, String(since), { lane: slug, event: 'conflict', status: status(slug), ...c }]),
        ...Object.entries(health.noCi).map(([slug, c]): [string, string, Obj] => [`@no_ci:${slug}`, c.head, { lane: slug, event: 'no_ci', status: status(slug), ...c }]),
      ]
      for (const [k, spell, event] of spells) {
        next[k] = spell
        if (cursor[k] !== spell) changes.push(event)
      }
      // One event per run, ever: the flag stays in the cursor after the lanes are gone.
      if (cursor['@advisor']) next['@advisor'] = true
      else {
        const lanes = advisorUnavailable(states)
        if (lanes.length) {
          next['@advisor'] = true
          changes.push({ event: 'advisor_unavailable', lanes })
        }
      }
      // Added lanes no worker is left to claim: once per set of them.
      const added = addedUnclaimed(ctx, a.run, states)
      if (added?.relaunch) {
        const spell = added.lanes.join(',')
        next['@added'] = spell
        if (cursor['@added'] !== spell) changes.push({ event: 'added_unclaimed', ...added })
      }
      const ended = runEnded(ctx, a.run, new Map(states))
      // Store every difference, not only the reported ones: a lane that went back to active (or whose
      // wait cleared) must be reported when it comes back to the same status.
      const stored = pyJson(pySortKeys(next), 1)
      if (stored !== pyJson(pySortKeys(cursor), 1)) writeAtomic(cursorFile, stored)
      return { changes, ended }
    })
    const stopping = stopRequested(ctx, a.run)
    if (found.changes.length || found.ended || stopping || nowSecs() >= deadline) {
      out(ctx, { changes: found.changes, ended: found.ended, timeout: !found.changes.length && !found.ended && !stopping })
      return
    }
    await poll(ctx.env)
  }
}
