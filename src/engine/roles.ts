// Roles: the track (waves) and the worker (dependency graph).
import { BARRIER_SCHEMA, CLAIM_SCHEMA, FINISH_SCHEMA, LINES_SCHEMA, RELEASE_SCHEMA, REPORT_SCHEMA, agentAs, confirmedStep, echoed, laneOf } from './agents.ts'
import { claimGrant } from '../shared/names.ts'
import { DONE_BEFORE, SATISFIED } from '../shared/status.ts'
import type { RunContext } from './context.ts'
import { deliverFinal, lifecycle, parseLines } from './lifecycle.ts'
import { type Final, barrierPrompt, claimPrompt, laneReportPrompt, statusPrompt, workerFinishPrompt, workerStartPrompt } from './prompts/coord.ts'
import { sem, withHot } from './sync.ts'

const isTrack = (ctx: RunContext) => (v: unknown) => v === ctx.TRACK

export async function trackMain(ctx: RunContext) {
  const { LANES, M, PLAN, RETRY, TRACK, rt: { log, parallel, phase } } = ctx
  phase('Coordinate')
  const st0 = await agentAs(ctx, 'coord', statusPrompt(ctx), { label: 'status', phase: 'Coordinate', model: M.coord, schema: LINES_SCHEMA })
  let STATE = parseLines(st0 && st0.lines)
  const laneSem = sem(LANES)
  const results = []
  const waves = PLAN.waves || []
  log(`track ${TRACK}: ${waves.length} waves, ${LANES} lane(s) at a time, ${Object.keys(STATE).length} lanes with saved state`)
  for (let wi = 0; wi < waves.length; wi++) {
    const mine = (waves[wi].lanes || []).filter((L: any) => L.track === TRACK).map((L: any) => Object.assign({ wave: waves[wi].name || String(wi + 1) }, L))
    const settled: any = {}
    for (const L of mine) { let res: any; settled[L.slug] = { p: new Promise(r => { res = r }), res: (s: any) => res(s) } }
    const runOne = async (L: any) => {
      const prev = STATE[L.slug]
      // A merged lane is never retried: a resume that keeps the retry list must not rerun it.
      // A lane saved as skipped never ran: its deps are checked again, and it runs once they have landed.
      const retrying = (RETRY.includes(L.slug) || (prev && prev.status === 'skipped')) && !(prev && prev.status === 'merged')
      if (prev && DONE_BEFORE.includes(prev.status) && !retrying) return { slug: L.slug, status: prev.status, pr: prev.pr, resumed: true }
      const same = (L.deps || []).filter((d: any) => settled[d])
      const sameSt = await Promise.all(same.map((d: any) => settled[d].p))
      const bad = (L.deps || []).filter((d: any) => {
        const s = settled[d] ? sameSt[same.indexOf(d)] : (STATE[d] && STATE[d].status)
        return !SATISFIED.has(s)
      })
      if (bad.length) {
        log(`${L.slug}: skipped, deps not merged: ${bad.join(', ')}`)
        return { slug: L.slug, status: 'skipped', notes: 'deps not merged: ' + bad.join(', '), record: true }
      }
      const retryPrev = prev && retrying ? Object.assign({}, prev, { status: 'active' }) : prev
      if (prev && retrying) L.retriedFrom = prev.status // the saved status, for laneModels' escalate
      const notStarted = { slug: L.slug, status: 'stopped', notes: 'run stopping: lane not started', record: true }
      if (ctx.STOPPING) return notStarted
      return withHot(ctx, L.hot || [], () => laneSem(() => ctx.STOPPING ? notStarted : lifecycle(ctx, L, retryPrev, retrying)))
    }
    const rs = await parallel(mine.map((L: any) => async () => {
      let r
      try { r = await runOne(L) } catch (e) { r = { slug: L.slug, status: 'failed', notes: String(e), record: true } }
      if (r.status === 'stopped' && !r.laneOnly) ctx.STOPPING = true
      settled[L.slug].res(r.status)
      STATE[L.slug] = Object.assign({}, STATE[L.slug], { status: r.status, pr: r.pr })
      return r
    }))
    results.push(...rs.filter(Boolean))
    // Outcomes only this engine decided (skipped, failed, not started): the barrier agent that runs
    // next records them in the lane state, so lw status and lw watch show them. No agent per lane.
    const outcomes = rs.filter((r: any) => r && r.record).map((r: any) => ({ slug: r.slug, status: r.status, notes: r.notes }))
    log(`track ${TRACK}: wave ${wi + 1} done (${rs.filter(r => r && r.status === 'merged').length}/${mine.length} merged); waiting for the other tracks`)
    // On the last wave the barrier agent also runs finish-track. It must echo the track it printed: an
    // agent that refused that command passed the barrier without finishing the track. The step is
    // safe to repeat (the barrier passes at once, finish-track is idempotent), so a fresh agent runs it
    // once more, then the track fails loudly.
    const last = wi === waves.length - 1
    let b: any = null
    let finishOk = true
    for (const label of last ? [`barrier:w${wi + 1}`, `barrier:w${wi + 1}:retry`] : [`barrier:w${wi + 1}`]) {
      b = null
      for (let tries = 0; tries < 20; tries++) {
        b = await agentAs(ctx, 'coord', barrierPrompt(ctx, wi, last, outcomes), { label, phase: 'Coordinate', model: M.coord, schema: BARRIER_SCHEMA })
        if (b && (b.passed || b.stop)) break
      }
      finishOk = !last || !b || b.stop || !b.passed || echoed(b, 'finished', isTrack(ctx))
      if (finishOk) break
      if (label === `barrier:w${wi + 1}`) log(`track ${TRACK}: the barrier agent of the last wave did not return the finish-track output (no "finished" answer); running the step again`)
    }
    if (!finishOk) throw new Error(`track ${TRACK}: the barrier agent of the last wave twice returned without the output of finish-track, so the track is not marked finished (epoch ${ctx.EPOCH}); relaunch the track with the same epoch`)
    if (!b || b.stop || !b.passed) { log(`track ${TRACK}: stopping after wave ${wi + 1} (${b && b.stop ? 'STOP' : 'barrier did not pass'})`); break }
    STATE = Object.assign(STATE, parseLines(b.lines))
  }
  return results.map((r: any) => ({ slug: r.slug, status: r.status, pr: r.pr, rounds: r.rounds, resumed: r.resumed, merge_sha: r.merge_sha, notes: r.notes, history: r.history,
    summary: r.impl ? r.impl.summary : undefined, closes: r.impl ? r.impl.closes : undefined, followups: r.impl ? r.impl.followups_filed : undefined,
    review: r.review ? r.review.summary : undefined }))
}

// ---------------------------------------------------------------------------
// Worker role: one lane after another from the dependency graph, up to LANES at a time. lw claim
// decides what is ready (deps merged, no hot or touches conflict with a running lane) across all
// workers; the lane itself runs the same lifecycle as in a track. A lane's final message waits for
// the worker's next coordinator agent (the claim, or the finish at the end), so one agent runs
// between two lanes: it delivers the final, reports the lane with --done and claims the next. While
// a long claim is in flight, a lane that ends meanwhile gets a short report agent instead: the
// final and --done, never a claim.
// ---------------------------------------------------------------------------
// Delivers each final; one that could not be delivered goes back into `undelivered`, so the worker's next
// coordinator agent (the claim, the finish) sends it again (--once makes a repeat a no-op).
async function deliverFinals(ctx: RunContext, undelivered: Final[], list: Final[]) {
  for (const f of list) if (!await deliverFinal(ctx, f.slug, f.data)) undelivered.push(f)
}

export async function workerMain(ctx: RunContext) {
  const { EPOCH, LANES, M, RUN, TRACK, WAIT_CALLS, rt: { log, phase } } = ctx
  // The lane a claim answer may start: one lw claim granted to this worker in this epoch. An answer
  // that carries the grant starts it even when the agent also added done or stop: a run-ending field
  // an agent adds never beats what the CLI printed (#148). A lane name without its grant (copied by
  // the claim agent from elsewhere, e.g. its own --done argument) is no grant.
  // A lane added to the running run is not in the launch plan: the grant proves the claim, and its
  // definition is read from the run's stored plan.
  const grantedLane = async (c: any) => c && typeof c.lane === 'string' && c.grant === claimGrant(RUN, c.lane, TRACK, EPOCH)
    ? laneOf(ctx, c.lane, 'Coordinate', `worker ${TRACK}`) : null
  phase('Coordinate')
  // The release answer must carry the list lw release-worker printed ({"released":[...]}). A release that
  // never ran is not fatal: lw claim offers this worker's own unstarted claim again before anything else,
  // and the finish step releases what is left. So a second miss is logged, not thrown.
  const rel = await confirmedStep(ctx, { label: 'release', phase: 'Coordinate', model: M.coord, who: `worker ${TRACK}`, output: 'release-worker', field: 'released', prompt: workerStartPrompt(ctx), schema: RELEASE_SCHEMA, check: e => echoed(e, 'released', Array.isArray) })
  if (!rel.confirmed) log(`worker ${TRACK}: the release agent twice returned without the output of release-worker${rel.end && rel.end.error ? ` (${String(rel.end.error).slice(0, 200)})` : ''}; going on: the claim step offers this worker's own unstarted claims again`)
  const active = new Map()
  const results: any = []
  let done: any = [] // slug=status of lanes finished since the last claim
  let finals: Final[] = [] // final messages not delivered yet
  const exits: any = [] // implementation agents still ending after their lane returned
  let finished = false
  let fails = 0
  // Running lanes whose review agent returned held: their merge waits for a green base. Held lanes
  // leave no slot for the base fix, so with every slot taken one claim for it alone goes beyond
  // them (lw claim --base-fix). A held lane's new review agent starts once that claim answered, or
  // once the fix it granted ended: meanwhile the fix has the held agent's place.
  const held = new Set<string>()
  let wantFix = false
  const resumes: (() => void)[] = []
  const resumeAll = () => resumes.splice(0).forEach(f => f())
  const beyondHeld = () => wantFix && !finished && !ctx.STOPPING && active.size >= LANES && active.size - held.size < LANES
  let wake = () => {}
  let woken: Promise<void>
  const sleep = () => { woken = new Promise<void>(r => { wake = () => { r(); sleep() } }) }
  sleep()
  const onHeld = (slug: string) => new Promise<void>(resolve => {
    held.add(slug)
    wantFix = true
    if (!beyondHeld()) return resolve()
    resumes.push(resolve)
    wake()
  })
  log(`worker ${TRACK}: claiming lanes, ${LANES} at a time`)
  // The claim in flight. With lanes running it polls for WAIT_CALLS waits (one agent per
  // WAIT_CALLS x WAIT_SECS while nothing is claimable) and the loop races it against the lanes; a
  // lane that ends meanwhile is reported by a short agent, never by a second claim (two claims of
  // one worker could be granted the same lane). `claimed` is its answer once it returned.
  let claim: Promise<any> | null = null
  let claimed: { c: any, sent: any, sentFinals: Final[], baseFix: boolean } | null = null
  const reports = new Set<Promise<any>>() // short agents reporting lanes that ended during a claim
  let reportFails = 0 // report agents that failed in a row: the second one gives up on --done
  for (;;) {
    const baseFix = beyondHeld()
    if (!claim && !finished && !ctx.STOPPING && (active.size < LANES || baseFix)) {
      // Lanes that finish while this call runs land in `done` again; only what it carries is cleared.
      const sent: any = done
      const sentFinals = finals
      done = []
      finals = []
      claim = agentAs(ctx, 'coord', claimPrompt(ctx, sent, WAIT_CALLS, [...active.keys()], sentFinals, baseFix), { label: 'claim', phase: 'Coordinate', model: M.coord, schema: CLAIM_SCHEMA })
        .then(c => { claimed = { c, sent, sentFinals, baseFix }; return c })
    }
    if (claim) {
      await Promise.race([claim, ...active.values(), ...reports])
      if (!claimed) {
        // A lane ended while the claim polls: its final and --done go out now, not after the claim.
        if (done.length || finals.length) {
          if (reportFails >= 2) {
            // Two report agents failed: the finals go out directly, --done rides with the claim.
            await deliverFinals(ctx, finals, finals.splice(0))
          } else {
            const sent: any = done
            const sentFinals = finals
            done = []
            finals = []
            // A failed report wakes the loop (the race holds it) and is sent again, up to twice.
            // The answer must echo {"recorded":true} from --record-only (present whenever lanes are reported);
            // an agent that refused its commands counts as a failed one, like an agent that crashed.
            const rep: Promise<any> = agentAs(ctx, 'coord', laneReportPrompt(ctx, { finals: sentFinals, done: sent }), { label: 'report', phase: 'Coordinate', model: M.coord, schema: REPORT_SCHEMA })
              .catch(() => null)
              .then(r => {
                reports.delete(rep)
                if (r && (!sent.length || echoed(r, 'recorded', v => v === true))) reportFails = 0
                else {
                  reportFails++
                  if (r) log(`worker ${TRACK}: the report agent did not return the --record-only output (no "recorded" answer); ${reportFails >= 2 ? 'the finals go out directly and --done rides with the claim' : 'reporting again'}`)
                  done = sent.concat(done)
                  finals = sentFinals.concat(finals)
                }
              })
            reports.add(rep)
          }
        }
        continue
      }
      const { c, sent, sentFinals, baseFix: forFix } = claimed as { c: any, sent: any, sentFinals: Final[], baseFix: boolean }
      claim = null
      claimed = null
      reportFails = 0
      const L = await grantedLane(c)
      // Held lanes waiting on a --base-fix claim: until the lane it started ends, else no longer.
      const behind = forFix && L ? resumes.splice(0) : []
      resumeAll()
      // A granted lane that was not read: whatever else the answer says is unusable too (a real stop is printed again).
      const unread = !L && !!c && typeof c.lane === 'string' && c.grant === claimGrant(RUN, c.lane, TRACK, EPOCH)
      if (c && c.lane && !L) log(`worker ${TRACK}: the claim answer names lane ${String(c.lane)} ${unread ? 'whose definition was not read' : 'without its grant for this worker and epoch'}${c.done || c.stop ? ' and says it is done' : ''}: not started`)
      if (!c || unread || !(L || c.stop || c.done || c.wait)) {
        // No answer, or one this worker cannot use (an unknown or ungranted lane): report the lanes
        // again next time, and never loop on it. A lane the CLI claimed but the answer lost is offered again.
        done = sent.concat(done)
        finals = sentFinals.concat(finals) // sent again: --once makes a repeat a no-op
        if (++fails > 3) { finished = true; log(`worker ${TRACK}: the claim step failed repeatedly; finishing the lanes under way`) }
      } else {
        fails = 0
        if ((c.skipped || []).length) log(`worker ${TRACK}: skipped (deps did not land): ${c.skipped.join(', ')}`)
        if (L) {
          const prev = parseLines([c.prev_line || ''])[L.slug]
          const lane: any = Object.assign({ wave: '-' }, L)
          // A retried lane resumes, whatever it ended with; the saved status picks laneModels' escalate.
          if (prev && c.retried) { lane.retriedFrom = prev.status; prev.status = 'active' }
          active.set(L.slug, lifecycle(ctx, lane, prev, !!c.retried, true, ctx.BASE_FIX ? onHeld : undefined)
            .catch(e => ({ slug: L.slug, status: 'failed', notes: String(e) }))
            .then(r => {
              active.delete(L.slug)
              held.delete(L.slug)
              behind.forEach(f => f())
              results.push(r)
              done.push(`${r.slug}=${r.status}`)
              if (r.final) finals.push({ slug: r.slug, data: r.final })
              if (r.exit) exits.push(r.exit.then((x: any) => { r.impl = x && x.r }))
              if (r.status === 'stopped' && !r.laneOnly) ctx.STOPPING = true
              return r
            }))
          continue
        }
        if (c.stop) ctx.STOPPING = true
        // --base-fix answers done when it has nothing beyond the held lanes, not when the run is done.
        if (forFix && c.done && !c.stop) wantFix = false
        else if (c.stop || c.done) {
          finished = true
          if ((c.waiting_owner || []).length) log(`worker ${TRACK}: waiting for an owner-approved dep: ${c.waiting_owner.join(', ')}`)
          if ((c.waiting_on || []).length) log(`worker ${TRACK}: waiting for an overlapping lane to land: ${c.waiting_on.join('; ')}`)
        } else if (c.wait) continue // claim again: lanes other workers finish free new ones (one call at a time)
      }
    }
    if (!active.size) {
      if (finished || ctx.STOPPING) break
      continue
    }
    // No claim comes before the next lane ends (none left, stopping, or every slot busy): a final
    // cannot wait for one, or its implementation agent idles until then.
    await deliverFinals(ctx, finals, finals.splice(0))
    if (beyondHeld()) continue
    resumeAll() // no claim is coming that a held lane could wait for
    await Promise.race([...active.values(), woken!])
  }
  // The reports under way land before the finish agent reads `done` and `finals`.
  await Promise.all([...reports])
  // One agent ends the worker: the finals left, the lanes finished since the last claim, and the
  // release of every claim this worker still holds, whatever ended it (stop, done, a claim step that
  // gave up): a claim whose answer was lost or never started stays open under an ended worker
  // otherwise, and other workers wait on it and its conflicts until a relaunch; then finish-track.
  // The answer must carry the JSON finish-track printed ({"finished":"<track>"}): an agent that refused
  // its commands answers with empty lines, and the run would wait on a worker that never finished. A
  // missing answer runs the step once more with a fresh agent (every command of it is safe to repeat);
  // a second miss fails the worker loudly. Without finish-track the merger never sees the track end.
  const { end, confirmed } = await confirmedStep(ctx, { label: 'finish', phase: 'Coordinate', model: M.coord, who: `worker ${TRACK}`, output: 'finish-track', field: 'finished', prompt: workerFinishPrompt(ctx, { finals, done }), schema: FINISH_SCHEMA, check: e => echoed(e, 'finished', isTrack(ctx)) })
  // Without a confirmed finish the finals may not have gone out: an implementation agent waits for its final.
  // An implementation agent whose final still did not go out is not waited for: it idles on its own.
  if (!confirmed) await deliverFinals(ctx, finals, finals.splice(0))
  if (confirmed || !finals.length) await Promise.all(exits)
  if (end && end.error) throw end.error
  if (!confirmed) throw new Error(`worker ${ctx.TRACK}: the finish agent twice returned without the output of finish-track, so the worker is not marked finished (epoch ${ctx.EPOCH}); relaunch the worker with the same epoch`)
  return results.map((r: any) => ({ slug: r.slug, status: r.status, pr: r.pr, rounds: r.rounds, merge_sha: r.merge_sha, notes: r.notes, history: r.history,
    summary: r.impl ? r.impl.summary : undefined, closes: r.impl ? r.impl.closes : undefined, followups: r.impl ? r.impl.followups_filed : undefined,
    review: r.review ? r.review.summary : undefined }))
}
