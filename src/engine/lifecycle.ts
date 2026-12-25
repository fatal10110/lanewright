import { HELD_REVIEWER_SCHEMA, IMPL_SCHEMA, REVIEWER_SCHEMA, SEND_SCHEMA, STATE_SCHEMA, WAIT_SCHEMA, agentAs, confirmedStep, echoed } from './agents.ts'
import { DONE_BEFORE, FINAL } from '../shared/status.ts'
import { HELD_RESUME, NO_MERGER_NOTE, REFUSED } from '../shared/protocol.ts'
import { laneModels, type RunContext } from './context.ts'
import { GIVE_UP_REASON, deliverFinalPrompt, giveUpPrompt, implWatchPrompt, laneEndPrompt, retryDrainPrompt, watchPrompt } from './prompts/coord.ts'
import { briefPrompt, implPrompt, implResume, reviewerPrompt, reviewerResume } from './prompts/lane.ts'

export function parseLines(lines: any) {
  const st: any = {}
  for (const ln of (lines || [])) {
    const [slug, status, stage, pr, round] = String(ln).split('|')
    if (slug) st[slug] = { status: status || 'active', stage: stage || '', pr: pr ? Number(pr) : undefined, round: round ? Number(round) : 0 }
  }
  return st
}
export function parseData(s: any) {
  if (s && typeof s === 'object') return s
  try { return JSON.parse(s || '{}') } catch (e) { return {} }
}

// What lw send printed: the message's `seq`, or `skipped` when --once found the newest message of that kind.
const sentOk = (e: any) => echoed(e, 'seq', v => typeof v === 'number') || echoed(e, 'skipped', v => v === true)

// One coordinator agent that sends a lane's final message (a no-op after the review agent's). Its
// answer must echo what lw send printed, or a refusing agent leaves the implementation agent waiting
// for its final (up to maxIdleMin): the step runs once more with a fresh agent, and a second miss is
// logged, not thrown (the lane's outcome is decided, and a throw would turn it into a failed one).
// Returns whether the final was delivered: a caller must not wait for the implementation agent when it was not.
export async function deliverFinal(ctx: RunContext, slug: string, data: any): Promise<boolean> {
  const { confirmed, end } = await confirmedStep(ctx, { label: `final:${slug}`, phase: 'Coordinate', model: ctx.M.coord, who: slug, output: 'lw send', field: 'seq', prompt: deliverFinalPrompt(ctx, { slug }, data), schema: SEND_SCHEMA, check: sentOk })
  if (!confirmed) ctx.rt.log(`${slug}: the final-delivery agent twice returned without the output of lw send${missWhy(end)}; the final is not delivered, so the lane does not wait for its implementation agent`)
  return confirmed
}
const missWhy = (end: any) => end && end.error ? ` (${String(end.error).slice(0, 200)})` : ''

// One coordinator agent that ends a lane no implementation agent is running for: it sends the final
// (a no-op after the review agent's) and, for a merged lane, removes the worktrees; the answer must
// echo the last command's output (`removed` for a merged lane, else `seq`/`skipped`). Same retry and
// the same loud log as deliverFinal. Returns whether the lane was ended.
export async function endLane(ctx: RunContext, slug: string, data: any): Promise<boolean> {
  const merged = data && data.reason === 'merged'
  const { confirmed, end } = await confirmedStep(ctx, {
    label: `laneend:${slug}`, phase: 'Coordinate', model: ctx.M.coord, who: slug, output: merged ? 'lw worktree --remove' : 'lw send', field: merged ? 'removed' : 'seq',
    prompt: laneEndPrompt(ctx, { slug }, data), schema: SEND_SCHEMA,
    check: e => merged ? echoed(e, 'removed', v => typeof v === 'string' && v !== '') : sentOk(e),
  })
  if (!confirmed) ctx.rt.log(`${slug}: the lane-end agent twice returned without the output of ${merged ? 'lw worktree --remove' : 'lw send'}${missWhy(end)}; ${merged ? 'the worktrees of the merged lane may be left' : 'the final may not be delivered'}`)
  return confirmed
}

// One coordinator agent that tells a lane's review agent the implementation agent gave up, so it
// returns blocked now instead of waiting for a ready until maxIdleMin. Same retry as deliverFinal; a
// step that still fails is logged and leaves the old behavior (the review agent ends the lane, stalled at worst).
export async function notifyGaveUp(ctx: RunContext, slug: string) {
  const { confirmed, end } = await confirmedStep(ctx, { label: `giveup:${slug}`, phase: 'Coordinate', model: ctx.M.coord, who: slug, output: 'lw send', field: 'seq', prompt: giveUpPrompt(ctx, { slug }), schema: SEND_SCHEMA, check: sentOk })
  if (!confirmed) ctx.rt.log(`${slug}: could not notify the review agent${missWhy(end)}: the give-up notice was not sent, so the review agent may wait for a ready until it gives up itself`)
}

// ---------------------------------------------------------------------------
// Track role: one lane = one long-lived implementation agent + one long-lived review agent
// ---------------------------------------------------------------------------
// A deferred final (a worker's lane): the lane returns with `final` (the message's data) and `exit`
// (the implementation agent's run) instead of sending it and waiting; the worker's next coordinator
// agent delivers it.
// onHeld: the review agent returned held (the base is red and its fix needs this lane's slot); it
// resolves when a new review agent may start waiting for the merge.
export async function lifecycle(ctx: RunContext, L: any, prev: any, retried: any, deferFinal = false, onHeld?: (slug: string) => Promise<void>) {
  const { BRIEF, M, MAX_CHECKPOINTS, MAX_IMPL_MIN, MAX_ROUNDS, RESTARTS, WAIT_CALLS, WAIT_SECS, rt: { log } } = ctx
  const slug = L.slug
  const history: any = []
  const resuming = prev && !DONE_BEFORE.includes(prev.status) && prev.stage ? prev : null
  // A retried lane gets a fresh round budget on top of the rounds it already used.
  const roundLimit = (retried && prev && prev.round ? prev.round : 0) + MAX_ROUNDS
  const runs: any = { impl: 0, review: 0 }
  const fails: any = { impl: 0, review: 0 } // early exits that are not checkpoints
  let checkpoints = 0
  let brief: any = null
  // The run arg brief: false switches the brief off for every lane, a lane's brief: false for that lane (#157).
  const briefOn = BRIEF && L.brief !== false
  // Set once the PR exists; agents started after it get a pointer to the brief, not the brief.
  let pushed = !!(resuming && resuming.stage !== 'impl')
  const live: any = { impl: null, review: null }
  const done: any = { impl: null, review: null }
  const seen: any = { impl: 0, review: 0 } // the run number whose exit the loop below has handled
  let gaveUp = false // the implementation agent exited too often after the first push
  // After a checkpoint past the first push no session-model agent runs: a cheap watcher holds the
  // implementation box, and a fresh implementation agent starts only for a review, ci or conflict message,
  // or a note sent with --wake (the only kind of note recv --peek returns).
  let implIdle = false
  let implWatch: any = null
  let implWatchFails = 0

  const start = (role: any, resume: any) => {
    const n = ++runs[role]
    done[role] = null
    const lm = laneModels(ctx, L)
    const model = role === 'impl' ? lm.implModel : lm.reviewModel
    const opts: any = role === 'impl'
      ? { label: `impl:${slug}${n > 1 ? '#' + n : ''}`, phase: 'Implement', schema: IMPL_SCHEMA }
      : { label: `review:${slug}${n > 1 ? '#' + n : ''}`, phase: 'Review', schema: ctx.BASE_FIX ? HELD_REVIEWER_SCHEMA : REVIEWER_SCHEMA }
    if (model) opts.model = model
    const effort = role === 'impl' ? lm.implEffort : lm.reviewEffort
    if (effort) opts.effort = effort
    const prompt = role === 'impl' ? implPrompt(ctx, L, resume, pushed ? null : brief, checkpoints < MAX_CHECKPOINTS) : reviewerPrompt(ctx, L, resume, roundLimit, briefOn && !!(brief || resuming))
    live[role] = agentAs(ctx, role, prompt, opts).catch(e => { log(`${slug}: ${role} agent failed: ${String(e).slice(0, 200)}`); return null }).then(r => {
      if (r && r.pr_number) pushed = true
      done[role] = r || { status: 'died', summary: `${role} agent died` }
      return { role, n, r: done[role] }
    })
  }
  const why = (role: any, r: any) => `The previous ${role === 'impl' ? 'implementation' : 'review'} agent of this lane exited early (${r.status}: ${(r.summary || '').slice(0, 300)}).`
  // Ends the lane with a final message to its implementation agent; res reads the result after it.
  const endWith = async (data: any, res: () => any) => {
    if (deferFinal) return Object.assign(res(), { final: data, exit: live.impl })
    // A final that could not be delivered leaves the implementation agent waiting: it is not waited for.
    if (await deliverFinal(ctx, slug, data)) await live.impl
    return res()
  }

  // A merged lane is never rerun, whatever a claim or a retry list says (L.retriedFrom: the status a
  // worker's retried lane had before the engine set it active).
  if ((L.retriedFrom || (prev && prev.status)) === 'merged') {
    log(`${slug}: already merged; not run again`)
    return { slug, status: 'merged', pr: prev && prev.pr, resumed: true, history }
  }
  // lw worktree refused the lane (its saved status is finished and it was not retried): the lane ends
  // with that status, and no final and no state write follow (a worker's --done never moves a finished
  // status). A saved status the engine does not know as finished (state changed since): failed.
  const refusedEnd = (by: string) => {
    const saved = L.retriedFrom || (prev && prev.status)
    const status = DONE_BEFORE.includes(saved) ? saved : 'failed'
    log(`${slug}: lw worktree refused the lane (${by}): a finished lane does not run again; ended as ${status}`)
    return { slug, status, pr: prev && prev.pr, refused: true, resumed: true, notes: 'lw worktree refused a finished lane', history }
  }
  // A retried lane may still hold the final messages of its earlier run: drop them first.
  // The last command, lw state --set status=active, prints the lane's state: its status echoes that all of them ran. A refused
  // drain leaves the earlier run's final in the box, which would end the new implementation agent at once, and a finished
  // status that lw worktree refuses: the run cannot go on with the lane, so a second miss fails it loudly.
  if (retried) {
    const dr = await confirmedStep(ctx, { label: `drain:${slug}`, phase: 'Coordinate', model: M.coord, who: slug, output: 'lw state', field: 'status', prompt: retryDrainPrompt(ctx, L), schema: STATE_SCHEMA, check: e => echoed(e, 'status', v => v === 'active') })
    if (!dr.confirmed) throw new Error(`${slug}: the retry drain agent twice returned without the output of lw state${missWhy(dr.end)}, so the messages of the earlier run may remain and the lane is not run; run the retry again`)
  }
  if (briefOn && !resuming) {
    const b = await agentAs(ctx, 'brief', briefPrompt(ctx, L), { label: `brief:${slug}`, phase: 'Implement', model: M.brief })
    if (typeof b === 'string' && b.trim() === 'STOP') { ctx.STOPPING = true; return { slug, status: 'stopped', history } }
    if (typeof b === 'string' && b.trim() === REFUSED) return refusedEnd('brief')
    if (typeof b === 'string' && b.trim()) brief = b.trim().slice(0, 24000)
    else if (b && typeof b === 'object' && b.brief) brief = String(b.brief).slice(0, 24000)
  }
  start('impl', resuming ? implResume(ctx, L, 'A previous implementation agent for this lane stopped (run restart).') : null)
  // A checkpoint hands the lane to a fresh implementation agent; anything else counts as an early exit.
  const checkpointed = (r: any) => r.status === 'checkpoint' && checkpoints < MAX_CHECKPOINTS && ++checkpoints
  const ckptWhy = 'The previous implementation agent of this lane checkpointed to keep its context small; you continue its work with an empty context.'

  // Until the first push only the implementation agent runs; a cheap watcher holds the second slot.
  let reviewing = pushed
  let idleMin = 0
  let watchFails = 0
  let firstWatch = true
  // An implementation agent's exit (a checkpoint above all) posts no mailbox message, so the watcher
  // races it instead of being waited out; a watcher still in flight is reused on the next pass.
  let watching: any = null
  const settle = async (res: any) => { if (watching) await watching; return res }
  while (!reviewing) {
    if (!watching) watching = agentAs(ctx, 'coord', watchPrompt(ctx, L, firstWatch), { label: `watch:${slug}`, phase: 'Coordinate', model: M.coord, schema: WAIT_SCHEMA }).catch(() => null).then(w => ({ w }))
    const ev = await Promise.race([watching, live.impl.then(() => null)])
    const w = ev && ev.w
    if (ev) watching = null
    if (w) firstWatch = false
    if (w && w.stop && !(w.messages || []).length) { ctx.STOPPING = true; await live.impl; return { slug, status: 'stopped', history, impl: done.impl } }
    const msgs = w ? (w.messages || []).map((m: any) => ({ kind: m.kind, data: parseData(m.data) })) : []
    const term = msgs.find((m: any) => m.kind === 'no_change' || m.kind === 'blocked')
    if (term) {
      await live.impl
      log(`${slug}: ${term.kind} — ${(term.data.summary || term.data.reason || '').slice(0, 160)}`)
      return { slug, status: term.kind, history, impl: done.impl }
    }
    if (msgs.some((m: any) => m.kind === 'ready')) { reviewing = pushed = true; break }
    if (done.impl) {
      seen.impl = runs.impl
      if (done.impl.status === 'stopped') ctx.STOPPING = true
      if (done.impl.status === REFUSED.toLowerCase()) return settle(refusedEnd('impl'))
      if (['no_change', 'blocked', 'stopped'].includes(done.impl.status)) return settle({ slug, status: done.impl.status, history, impl: done.impl })
      if (checkpointed(done.impl)) {
        history.push(`impl#${runs.impl} checkpoint`)
        if (done.impl.pr_number) {
          // The checkpoint follows the first push: its ready is in the mailbox, the watcher has not
          // reported it yet. Wait for it and hand the lane to the idle watcher, not a second session-model agent.
          let late: any = null
          for (let i = 0; i < 3 && !(late && (late.messages || []).some((m: any) => m.kind === 'ready')); i++) {
            if (!watching) watching = agentAs(ctx, 'coord', watchPrompt(ctx, L, firstWatch), { label: `watch:${slug}`, phase: 'Coordinate', model: M.coord, schema: WAIT_SCHEMA }).catch(() => null).then(w => ({ w }))
            late = (await watching).w
            watching = null
            if (late && late.stop && !(late.messages || []).length) { ctx.STOPPING = true; return { slug, status: 'stopped', history, impl: done.impl } }
          }
          if (late && (late.messages || []).some((m: any) => m.kind === 'ready')) {
            reviewing = pushed = implIdle = true
            break
          }
        }
        start('impl', implResume(ctx, L, ckptWhy))
        idleMin = 0
        continue
      }
      if (++fails.impl > RESTARTS) {
        // The last exit may follow a first push whose ready the watcher has not reported yet: then
        // the review side still finishes the lane, as it does for an exit after the push.
        const late = watching ? (await watching).w : null
        watching = null
        if (!(late && (late.messages || []).some((m: any) => m.kind === 'ready'))) return { slug, status: 'failed', notes: 'implementation agent exited too often', history, impl: done.impl }
        history.push(`impl gave up after the first push: ${done.impl.status}`)
        gaveUp = true
        reviewing = pushed = true
        break
      }
      history.push(`impl#${runs.impl} exited before the first push: ${done.impl.status}`)
      log(`${slug}: implementation agent exited (${done.impl.status}); starting a replacement`)
      start('impl', implResume(ctx, L, why('impl', done.impl)))
      idleMin = 0
      continue
    }
    if (!w) {
      if (++watchFails > 3) return endWith({ reason: 'failed' }, () => ({ slug, status: 'failed', notes: 'mailbox watcher failed repeatedly', history, impl: done.impl }))
      continue
    }
    watchFails = 0
    idleMin += WAIT_CALLS * WAIT_SECS / 60
    if (idleMin > MAX_IMPL_MIN) return endWith({ reason: 'stalled' }, () => ({ slug, status: 'stalled', history, impl: done.impl }))
  }

  log(`${slug}: first push ready; review agent starting`)
  start('review', resuming && resuming.stage !== 'impl' ? reviewerResume(ctx, L, 'A previous review agent for this lane stopped (run restart).') : null)
  if (gaveUp) await notifyGaveUp(ctx, slug)

  // A watcher on the implementation box (--peek: the cursor stays, the fresh agent's recv reads what it saw).
  const watchImpl = () => {
    implWatch = agentAs(ctx, 'coord', implWatchPrompt(ctx, L), { label: `implwatch:${slug}`, phase: 'Coordinate', model: M.coord, schema: WAIT_SCHEMA }).catch(() => null).then(w => ({ role: 'watch', w }))
  }
  // Ends the lane while no implementation agent runs: the coordinator sends the final and removes the
  // worktrees of a merged lane; that final also ends the watcher, which is then waited out.
  const endIdle = async (data: any, res: () => any) => {
    try {
      // The watcher ends on the final: without one it is not waited out.
      if (await endLane(ctx, slug, data) && implWatch) await implWatch
    } catch (e) { log(`${slug}: could not end the lane through a coordinator: ${String(e).slice(0, 200)}`) }
    return res()
  }
  if (implIdle) watchImpl()
  for (let guard = 0; guard < 50; guard++) {
    // Handle an exit the loop has not seen yet before waiting on anything: an agent can finish
    // while the other one is still being started, or both in the same tick.
    const exitOf = (role: any) => (done[role] && seen[role] < runs[role]) ? { role, n: runs[role], r: done[role] } : null
    let ev: any = exitOf('review') || exitOf('impl')
    if (!ev) {
      const pending = ['impl', 'review'].filter(role => !done[role]).map(role => live[role])
      if (implWatch) pending.push(implWatch)
      if (!pending.length) break
      ev = await Promise.race(pending)
    }
    if (ev.role === 'watch') {
      guard-- // a watcher's timeout is no round
      implWatch = null
      const w = ev.w
      if (w && w.stop && !(w.messages || []).length) { ctx.STOPPING = true; continue } // the review agent sees the stop too
      const msgs = w ? (w.messages || []).map((m: any) => m.kind) : []
      if (msgs.some((k: any) => ['review', 'ci', 'conflict', 'note'].includes(k)) || (!w && ++implWatchFails > 3)) {
        implIdle = false
        implWatchFails = 0
        log(`${slug}: ${msgs.join(', ') || 'no watcher answer'} for the implementation box; starting an implementation agent`)
        start('impl', implResume(ctx, L, ckptWhy))
      } else if (!msgs.length) watchImpl() // a timeout (or a failed watcher): hold the box again
      // A final alone needs no agent: the review agent that sent it returns next.
      continue
    }
    const { role, r } = ev
    seen[role] = ev.n
    if (role === 'review') {
      if (r.status === 'held' && onHeld) {
        guard-- // a hold is no round and no failure
        history.push(`review#${runs.review} held: the base is red`)
        log(`${slug}: held for a red base; making room for the base fix`)
        await onHeld(slug)
        start('review', reviewerResume(ctx, L, `${HELD_RESUME}: its merge request waits for a green base.`))
        continue
      }
      if (FINAL.includes(r.status)) {
        history.push(`review: ${r.status} — ${(r.summary || '').slice(0, 300)}`)
        log(`${slug}: ${r.status}${r.pr_number ? ' (PR #' + r.pr_number + ')' : ''}${r.merge_sha ? ' ' + r.merge_sha : ''}`)
        // A blocked answer after the implementation agent gave up is the lane's failure, not the owner's to unblock.
        const gaveUpBlocked = r.status === 'blocked' && fails.impl > RESTARTS
        // A lane stopped because its merge requests found no merge broker waits for a relaunch alone:
        // it is not the run stopping, so the worker or track goes on with its other lanes (#136).
        // A soft match on the summary its prompt names: an agent that words it otherwise stops the
        // run instead, which is safe (a relaunch resumes every stopped lane).
        const laneOnly = r.status === 'stopped' && String(r.summary || '').includes(NO_MERGER_NOTE)
        const res = () => ({ slug, status: gaveUpBlocked ? 'failed' : r.status, ...(gaveUpBlocked ? { notes: GIVE_UP_REASON, record: true } : {}), ...(laneOnly ? { laneOnly } : {}), pr: r.pr_number, rounds: r.rounds, merge_sha: r.merge_sha, history, impl: done.impl, review: r })
        if (implIdle) {
          if (r.status === 'stopped') { if (implWatch) await implWatch; return res() } // the watcher sees the stop itself
          return endIdle({ reason: r.status, merge_sha: r.merge_sha || '' }, res)
        }
        if (done.impl) return res()
        if (r.status === 'stopped') { await live.impl; return res() } // it sees the stop itself
        return endWith({ reason: r.status, merge_sha: r.merge_sha || '' }, res)
      }
      const implGone = done.impl && seen.impl === runs.impl && (FINAL.includes(done.impl.status) || fails.impl > RESTARTS)
      if (++fails.review > RESTARTS || implGone) {
        const res = () => ({ slug, status: 'failed', notes: 'review agent exited too often', history, impl: done.impl, review: r })
        return implIdle ? endIdle({ reason: 'failed' }, res) : done.impl ? res() : endWith({ reason: 'failed' }, res)
      }
      history.push(`review#${runs.review} exited: ${r.status}`)
      log(`${slug}: review agent exited (${r.status}); starting a replacement`)
      start('review', reviewerResume(ctx, L, why('review', r)))
      continue
    }
    // The implementation agent returned.
    if (FINAL.includes(r.status)) continue // it got its final message; the review agent returns next
    if (checkpointed(r)) {
      history.push(`impl#${runs.impl} checkpoint`)
      implIdle = true
      watchImpl()
      continue
    }
    if (++fails.impl > RESTARTS) {
      history.push(`impl gave up: ${r.status}`)
      if (!done.review) {
        // The review agent ends the lane: told so, it returns blocked at once (stalled at worst if the send fails).
        log(`${slug}: implementation agent gave up; telling the review agent`)
        await notifyGaveUp(ctx, slug)
        continue
      }
      return { slug, status: 'failed', notes: 'implementation agent exited too often', history, impl: r, review: done.review }
    }
    history.push(`impl#${runs.impl} exited: ${r.status}`)
    log(`${slug}: implementation agent exited (${r.status}); starting a replacement`)
    start('impl', implResume(ctx, L, why('impl', r)))
  }
  return { slug, status: (done.review && done.review.status) || 'failed', history, impl: done.impl, review: done.review }
}
