// ---------------------------------------------------------------------------
// Brokers: the merger and the helper broker each poll their request queue with a cheap take agent.
// The merger starts the helper broker, in its own Workflow, on the first helper request: a run whose
// lanes ask for no helper runs no helper agent and no helper poll.
// ---------------------------------------------------------------------------
// A take that reports stop without events may come from a poller that never ran take; one short
// take confirms it before the broker ends. Returns null when the stop is real.
// A deliver agent, tried twice; a request whose answer still could not be written is taken again.
import { LINES_SCHEMA, MERGE_SCHEMA, RETIRE_SCHEMA, TAKE_SCHEMA, WRITTEN_SCHEMA, agentAs, atAgentLimit, callAgent, confirmedStep, echoed, laneOf } from './agents.ts'
import { needsOwner, type RunContext } from './context.ts'
import { deliverPrompt, helperPrompt, mergePrompt, retirePrompt, takePrompt } from './prompts/broker.ts'
import { stopPrompt } from './prompts/coord.ts'
import { MERGE_RETRY_NOTES } from '../shared/names.ts'

// Statuses a merge result carries through to the lane even when its answered flag is false.
const PASSTHROUGH_STATUSES = ['conflict', 'ci_failed', 'threads_open', 'head_moved', 'merge_blocked', 'awaiting_owner']

export async function deliverAnswer(ctx: RunContext, id: any, text: any, phaseName: any) {
  const { M, RETAKE, rt: { log } } = ctx
  for (let i = 0; i < 2; i++) {
    // Written only when the agent says its mv succeeded: an agent that died, hit its turn cap or
    // failed the move did not write the answer.
    const r = await agentAs(ctx, 'deliver', deliverPrompt(ctx, id, text), { label: `deliver:${id}`, phase: phaseName, model: M.deliver, schema: WRITTEN_SCHEMA })
      .catch(e => { log(`answer for ${id} failed: ${String(e).slice(0, 200)}`); return null })
    if (r && r.written) return
  }
  RETAKE.add(String(id))
}

export async function confirmStop(ctx: RunContext, broker: any, phaseName: any, acked: any) {
  const { M, rt: { log } } = ctx
  const c = await agentAs(ctx, 'coord', takePrompt(ctx, broker, false, true, acked, [...ctx.RETAKE]), { label: 'take:confirm-stop', phase: phaseName, model: M.coord, schema: TAKE_SCHEMA })
    .catch(e => { log(`${broker} broker: the stop check failed: ${String(e).slice(0, 200)}`); return null })
  if (c && c.stop) return null
  log(`${broker} broker: a poller reported stop but the check did not confirm it; serving on`)
  return c || { events: [], timeout: true }
}

// A broker that ended on its own at the agent limit leaves the marker lw status lists, so the run's
// owner relaunches it (the same epoch: its first take re-serves what the ended one held).
async function retire(ctx: RunContext, broker: string, phaseName: string) {
  const { M, rt: { log } } = ctx
  const reason = `the ${broker} broker reached the agent limit (${ctx.AGENTS.n} of ${ctx.AGENT_LIMIT}): relaunch it with the same epoch`
  log(`${broker} broker: ${reason}`)
  // The marker is the only way the owner learns the broker ended on its own: the answer must echo the broker lw retire printed.
  // Cleanup: a second miss is logged, the broker ends all the same.
  const r = await confirmedStep(ctx, { label: 'retire', phase: phaseName, model: M.coord, who: `${broker} broker`, output: 'lw retire', field: 'retired', prompt: retirePrompt(ctx, broker, reason), schema: RETIRE_SCHEMA, check: e => echoed(e, 'retired', v => v === broker) })
  if (!r.confirmed) log(`${broker} broker: the limit marker was not written${r.end && r.end.error ? ` (${String(r.end.error).slice(0, 200)})` : ''}: the retire agent twice returned without the output of lw retire, so lw status will not list the broker as ended; relaunch it with the same epoch`)
}

// `helpers` (the merger): while it returns true the takes also report a waiting helper request,
// and `onHelpers` runs when one does.
export async function serve(ctx: RunContext, broker: any, phaseName: any, onEvents: any, helpers?: { want: () => boolean, start: () => void }) {
  const { M, RETAKE, rt: { log } } = ctx
  let requeued = false
  let acked: any = [] // ids of the last take that returned events; a take without events changes nothing
  let takeFails = 0
  // Takes go on while the run's agent count (every agent of this Workflow, failed ones too) is below
  // 90% of the limit; then the broker ends and returns true, never silently.
  for (;;) {
    if (atAgentLimit(ctx)) { log(`${broker} broker: ${ctx.AGENTS.n} of ${ctx.AGENT_LIMIT} agents used; taking no new request`); return true }
    const retaking = [...RETAKE]
    let t: any = await agentAs(ctx, 'coord', takePrompt(ctx, broker, !requeued, false, acked, retaking, !!helpers && helpers.want()), { label: 'take', phase: phaseName, model: M.coord, schema: TAKE_SCHEMA })
      .catch(e => { log(`${broker} broker: take failed: ${String(e).slice(0, 200)}`); return null })
    if (!t) {
      // An outage: the queue keeps every request while no take runs, so try again. After many
      // failures in a row, stop the run so lanes end stopped (resumable), not failed on a dead broker.
      // The broker ends only once the stop is confirmed (a stop agent that ran); while agents keep
      // failing it serves on, so lanes never wait on a broker that left without a STOP marker.
      if (++takeFails % 30 === 0) {
        log(`${broker} broker: the take step failed ${takeFails} times in a row; stopping the run (lw resume, then relaunch)`)
        // The stop counts only when the agent echoes the "stop": true lw stop printed; a miss runs it once more with a
        // fresh agent, and a second one leaves the broker serving on (no STOP marker exists to end the lanes).
        const s = await confirmedStep(ctx, { label: 'stop', phase: phaseName, who: `${broker} broker`, output: 'lw stop', field: 'stop', prompt: stopPrompt(ctx), schema: LINES_SCHEMA, check: e => echoed(e, 'stop', v => v === true) })
        if (s.confirmed) return false
        // Every agent has been failing for a very long time: nothing in this run can work any more.
        if (takeFails >= 3000) { log(`${broker} broker: no agent could run for ${takeFails} tries; giving up`); return false }
      }
      continue
    }
    takeFails = 0
    for (const id of retaking) RETAKE.delete(id)
    requeued = true // only a take that actually ran has re-served the orphans
    // Events are served even when stop is set (a real take never prints both); the next take re-reports a real stop.
    if (t.stop && !(t.events || []).length && !(t = await confirmStop(ctx, broker, phaseName, acked))) return false
    if ((t.events || []).length) acked = t.events.map((ev: any) => String(ev.id))
    if (t.helpers && helpers && helpers.want()) helpers.start()
    await onEvents(t.events || [])
  }
}

// Merger role: one merge agent at a time, for every track. It starts the helper broker beside its
// merge loop on the first helper request (and again if that broker ended while requests still come),
// with its own retake set so the two loops never re-serve each other's requests.
export async function mergerMain(ctx: RunContext) {
  const { HELPER_NAMES, M, TRACKS, rt: { log, phase } } = ctx
  phase('Merge')
  const handled: any = []
  const helped: any = []
  let helperRun: Promise<void> | null = null
  const helpers = {
    want: () => HELPER_NAMES.length > 0 && !helperRun && !atAgentLimit(ctx),
    start: () => {
      log('merger: a lane asked for a helper; starting the helper broker')
      helperRun = helperMain({ ...ctx, RETAKE: new Set<string>() }, false)
        .then(r => { helped.push(...r.served) }, e => { log(`merger: the helper broker failed: ${String(e).slice(0, 200)}`) })
        .then(() => { helperRun = null })
    },
  }
  log(`merger: serving merge requests for tracks ${TRACKS.join(',')}`)
  const limit = await serve(ctx, 'merge', 'Merge', async (events: any) => {
    for (const ev of events) {
      const slug = String(ev.from).split('/')[0]
      // Its labels and gates decide how it merges, so a lane that cannot be read is never merged.
      const L = await laneOf(ctx, slug, 'Merge', 'merger')
      if (!L) {
        await deliverAnswer(ctx, ev.id, JSON.stringify({ status: 'retry', notes: MERGE_RETRY_NOTES[2] }), 'Merge')
        handled.push(`${slug}: retry`)
        log(`merger: ${slug} retry: ${MERGE_RETRY_NOTES[2]}`)
        continue
      }
      // An owner-approval lane merges only on the request lw owner-approve queues (<lane>/owner);
      // any other request of such a lane only runs its other gates (the reviewer's gate check).
      const role = String(ev.from).split('/')[1]
      const how = needsOwner(ctx, L) ? (role === 'owner' ? 'owner' : 'gate') : 'merge'
      const m = await agentAs(ctx, 'merge', mergePrompt(ctx, ev, L, how), { label: `merge:${slug}`, phase: 'Merge', model: M.merge, schema: MERGE_SCHEMA })
        .catch(e => { log(`merger: merge agent for ${slug} failed: ${String(e).slice(0, 200)}`); return null })
      if (m && !m.answered && m.status === 'base_red') {
        // Held: the request stays taken, and the CLI queues it again once the base is green.
      } else if (m && !m.answered && PASSTHROUGH_STATUSES.includes(m.status)) {
        // The merge agent reported a definite status without setting answered: deliver it (with the request's
        // head) instead of a retry, which would loop the lane without ever showing it the conflict.
        let head = ''
        try { head = String(JSON.parse(String(ev.question)).head || '') } catch { /* an unparsable question: no head */ }
        await deliverAnswer(ctx, ev.id, JSON.stringify({ status: m.status, merge_sha: '', file: '', head, notes: m.notes || '' }), 'Merge')
      } else if (!m || !m.answered) await deliverAnswer(ctx, ev.id, JSON.stringify({ status: 'retry', notes: MERGE_RETRY_NOTES[m ? 0 : 1] }), 'Merge')
      handled.push(`${slug}: ${m ? m.status : 'failed'}`)
      log(`merger: ${slug} ${m ? m.status : 'failed'}${m && m.merge_sha ? ' ' + m.merge_sha : ''}`)
    }
  }, helpers)
  // The helper broker ends on the same stop or finished tracks as the merge loop.
  while (helperRun) await helperRun
  if (limit) await retire(ctx, 'merge', 'Merge')
  return { handled, served: helped, ...(limit ? { limit: true } : {}) }
}

// Helper role: serve helper requests from every track. A helper is defined in the profile:
// {describe, task?, role?: 'scout'|'runner'|..., agentType?, model?, effort?, perLane?}. An
// agentType names a project agent (missing: the lane gets an error answer); a role runs the plugin's
// slim lw-<role> type; neither runs lw-scout. The helper types are read-only, so a deliver agent
// writes each answer back. `own`: false when the merger runs it beside its merge loop.
export async function helperMain(ctx: RunContext, own = true) {
  const { HELPERS_DEF, HELPER_NAMES, M, TRACKS, rt: { log, phase } } = ctx
  if (own) phase('Helpers')
  const perLane: any = {}
  const counted = new Set()
  const denied = new Set()
  const served: any = []
  const deliver = (id: any, text: any) => deliverAnswer(ctx, id, text, 'Helpers')
  const helperRun = (ev: any) => {
    const h = HELPERS_DEF[ev.type]
    if (!h) return Promise.resolve(`ERROR: unknown helper type ${ev.type}. Use ${HELPER_NAMES.join(', ')}.`)
    const opts: any = { label: `${ev.type}:${ev.from}`, phase: 'Helpers' }
    const model = h.model || (h.agentType ? null : M[h.role || 'scout'])
    if (model) opts.model = model
    // The helper's own effort, else efforts.<role>; a project agentType (callAgent below) gets it too.
    const effort = h.effort || ctx.EF[h.role || 'scout']
    if (effort) opts.effort = effort
    if (h.agentType) {
      // A project helper type that is missing never falls back to the default subagent (every tool):
      // the lane gets an error answer and does the lookup itself.
      return callAgent(ctx, helperPrompt(ctx, ev), Object.assign({}, opts, { agentType: h.agentType })).catch(e => {
        if (!/agent type .* not found/i.test(String(e))) throw e
        log(`helper agent type ${h.agentType} is not in this session's registry; ${ev.type} requests get an error answer`)
        return `ERROR: the ${ev.type} helper's agent type ${h.agentType} is not installed in this session. Do this lookup inline.`
      })
    }
    // No agentType: the helper runs as a slim plugin role, read-only lw-scout unless it names one.
    return agentAs(ctx, h.role || 'scout', helperPrompt(ctx, ev), opts)
  }
  log(`helper broker: serving ${HELPER_NAMES.join(', ') || 'no'} helpers for tracks ${TRACKS.join(',')}`)
  const limit = await serve(ctx, 'helper', 'Helpers', async (events: any) => {
    // The whole batch (the helper agents and the deliver agents) is served before the next take: a take
    // polls for up to an hour, and at a low agent cap a deliver agent queued behind it would leave
    // the lane waiting on an answer that is already written.
    const batch: any = []
    for (const ev of events) {
      const lane = String(ev.from).split('/')[0]
      const limit = (HELPERS_DEF[ev.type] || {}).perLane
      if (denied.has(String(ev.id))) {
        // Denied before, and the denial could not be written: deny it again, never serve it.
        batch.push(deliver(ev.id, `DENIED: the ${ev.type} limit (${limit} per lane) is used up for ${lane}. Ask a cheaper helper for single facts or research inline.`))
        continue
      }
      if (limit && !counted.has(String(ev.id))) {
        counted.add(String(ev.id)) // a request served again (its answer could not be written) counts once
        const k = lane + '/' + ev.type
        perLane[k] = (perLane[k] || 0) + 1
        if (perLane[k] > limit) {
          denied.add(String(ev.id))
          batch.push(deliver(ev.id, `DENIED: the ${ev.type} limit (${limit} per lane) is used up for ${lane}. Ask a cheaper helper for single facts or research inline.`))
          continue
        }
      }
      served.push(`${ev.type} ${ev.from}`)
      batch.push(helperRun(ev).catch(e => { log(`helper ${ev.type} for ${ev.from} failed: ${String(e).slice(0, 200)}`); return null }).then(ans =>
        deliver(ev.id, ans ? String(ans) : `ERROR: the ${ev.type} helper failed. Research inline.`)))
    }
    await Promise.all(batch)
  })
  if (limit && own) await retire(ctx, 'helper', 'Helpers')
  log(`helper broker: served ${served.length} requests`)
  return { served, ...(limit ? { limit: true } : {}) }
}
