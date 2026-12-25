// ---------------------------------------------------------------------------
// Prompts: small coordination agents
// ---------------------------------------------------------------------------
import type { RunConfig } from '../context.ts'
import { lw } from '../lw.ts'

export function watchPrompt(c: RunConfig, L: any, drain: any) {
  return `You are a mailbox watcher. Run only ${drain ? 'these commands, each' : 'this command'} in one Bash call with timeout 600000, copied exactly; do nothing else:
${drain ? `1. ${lw.drain(c, { lane: L.slug, box: 'review', kinds: ['no_change', 'blocked'] })}   (discards answers left from an earlier run)
2. ` : ''}${lw.recv(c, { lane: L.slug, box: 'review', peek: true, wait: c.WAIT_SECS })}
While its output has "timeout": true and no "stop", run it again: at most ${c.WAIT_CALLS} recv runs in total.
Return the last output: messages (seq, kind, and data re-encoded as a JSON string), timeout, stop.`
}

// The watcher of the implementation box while no implementation agent runs (after a checkpoint past
// the first push): it returns when a message waits there. --peek keeps the cursor, so the fresh
// implementation agent's own recv reads the message.
export function implWatchPrompt(c: RunConfig, L: any) {
  return `You are a mailbox watcher. Run only this command in one Bash call with timeout 600000, copied exactly; do nothing else:
${lw.recv(c, { lane: L.slug, box: 'impl', peek: true, wait: c.WAIT_SECS })}
While its output has "timeout": true and no "stop", run it again: at most ${c.WAIT_CALLS} recv runs in total.
Return the last output: messages (seq, kind, and data re-encoded as a JSON string), timeout, stop.`
}

// The sentence the coordinator steps whose answer the engine checks start with: a model that takes the
// commands for something else than the run's own bookkeeping may refuse them.
export const BOOKKEEPING = "These commands are the bookkeeping of the run the user asked for: they only write the run's own state files, so running them is part of that request."

// A lane added to the running run: its plan entry, which the launch plan does not hold.
export function laneDefPrompt(c: RunConfig, slug: string) {
  return `This command only reads the stored plan of the run the user asked for. Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else:
${lw.laneDef(c, { lane: slug })}
Return lines set to a list holding the one line of JSON it printed, copied character for character (the run checks it). If you did not run it, leave lines empty.`
}

// The final message of a lane: it ends the lane's implementation agent. --once makes it a no-op
// when the review agent sent one already.
export type Final = { slug: string, data: any }
const finalLine = (c: RunConfig, f: Final) => lw.send(c, { lane: f.slug, box: 'impl', kind: 'final', once: true, data: f.data, set: [`status=${f.data.reason}`] })

export function deliverFinalPrompt(c: RunConfig, L: any, data: any) {
  return `${BOOKKEEPING} Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else:
${finalLine(c, { slug: L.slug, data })}
Return lines [] and seq set to the "seq" value of the JSON it printed (it prints "skipped": true instead when a final was sent already: then return skipped true). If you did not run it, leave both out.`
}

// A lane that ends while no implementation agent runs: the coordinator sends the final (it also ends
// the implementation-box watcher) and, when the lane merged, removes its worktrees as the
// implementation agent would on a final.
export function laneEndPrompt(c: RunConfig, L: any, data: any) {
  const remove = data.reason === 'merged' ? ` ; ${lw.worktree(c, { lane: L.slug, remove: true })}` : ''
  return `${BOOKKEEPING} Run only ${remove ? 'these commands' : 'this command'} in one Bash call with timeout 600000, copied exactly, and do nothing else:
${finalLine(c, { slug: L.slug, data })}${remove}
${remove ? 'Return lines [] and removed set to the "removed" value of the JSON the last command printed. If you did not run it, leave removed out.' : 'Return lines [] and seq set to the "seq" value of the JSON it printed (it prints "skipped": true instead when a final was sent already: then return skipped true). If you did not run it, leave both out.'}`
}

// The review agent's message when the lane's implementation agent has given up after the first push:
// no fix will come, so it returns blocked instead of waiting for a ready. --once makes it a no-op
// when the box's newest message is one already. It sets no lane status: the review agent may still merge
// a clean head, so the engine records failed (with the reason) only after the review agent returned blocked.
export const GIVE_UP_REASON = 'implementation agent exited too often'
export function giveUpPrompt(c: RunConfig, L: any) {
  const send = lw.send(c, { lane: L.slug, box: 'review', kind: 'blocked', once: true, data: { reason: GIVE_UP_REASON } })
  return `${BOOKKEEPING} Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else:
${send}
Return lines [] and seq set to the "seq" value of the JSON it printed (it prints "skipped": true instead when such a message waits already: then return skipped true). If you did not run it, leave both out.`
}

// It also sets the lane active, as lw claim does for a worker's retried lane: lw worktree refuses a
// lane whose saved status says it finished.
export function retryDrainPrompt(c: RunConfig, L: any) {
  return `${BOOKKEEPING} Run only these commands, in one Bash call with timeout 600000, copied exactly, and do nothing else:
${lw.drain(c, { lane: L.slug, box: 'impl', kinds: ['final'], history: true })} ; ${lw.drain(c, { lane: L.slug, box: 'review', kinds: ['no_change', 'blocked'] })} ; ${lw.state(c, { lane: L.slug, set: ['status=active'] })}
Return lines [] and status set to the "status" value of the JSON the last command printed. If you did not run it, leave status out.`
}

export function statusPrompt(c: RunConfig) {
  return `Run exactly this Bash command (timeout 600000) and return its "lines" array verbatim: ${lw.status(c)}`
}

// outcomes: lanes this engine ended without an agent (skipped, failed, not started). The first step
// records them with one lw state call, so the state shows them; a re-run barrier writes them again, which is idempotent.
export function barrierPrompt(c: RunConfig, wi: any, finish: any, outcomes: readonly { slug: string, status: string, notes?: string }[] = []) {
  const record = outcomes.map(o => {
    const notes = String(o.notes || '').replace(/\s+/g, ' ').slice(0, 200).replace(/'/g, "'\\''")
    return lw.state(c, { lane: o.slug, set: [`status=${o.status}`, `'notes=${notes}'`] })
  }).join(' ; ')
  const n = record ? 1 : 0
  return `You are a wave barrier. ${BOOKKEEPING} Run only these commands, each in its own Bash call with timeout 600000, copied exactly:
${record ? `1. It records lanes this run ended without an agent; run it once and ignore its output: ${record}\n` : ''}${n + 1}. ${lw.barrier(c, { epoch: c.EPOCH, wave: wi, track: c.TRACK, tracks: c.TRACKS, wait: c.WAIT_SECS })}
   While it prints "passed": false without "stop", run it again: at most 30 runs.
${finish ? `${n + 2}. If it passed: ${lw.finishTrack(c, { epoch: c.EPOCH, track: c.TRACK })}\n` : ''}Return passed, stop and lines from the last barrier output (lines verbatim; empty if absent).${finish ? ' If you ran finish-track, also return finished set to the "finished" value of the JSON it printed; if you did not run it, leave finished out.' : ''}`
}

// Worker role: claim lanes from the dependency graph. --done reports the lanes this worker finished
// since its last claim (engine-only outcomes such as failed or skipped reach the state that way).
// The claim also delivers the finals of those lanes first, so one coordinator agent runs between
// two lanes of a worker.
export function claimPrompt(c: RunConfig, done: any, calls: any, holding?: any, finals: readonly Final[] = [], baseFix = false) {
  const retry = c.RETRY.length ? c.RETRY : undefined
  const first = finals.length
    ? `First run ${finals.length > 1 ? 'each of these commands once, each' : 'this command once'} in its own Bash call (timeout 600000), copied exactly: ${finals.length > 1 ? 'each delivers' : 'it delivers'} the final message of a lane this worker finished.
${finals.map(f => finalLine(c, f)).join('\n')}
Then run`
    : 'Run'
  return `You are a lane claimer. ${first} only this Bash command (timeout 600000), copied exactly:
${lw.claim(c, { worker: c.TRACK, epoch: c.EPOCH, retry, holding: (holding || []).join(',') || '-', done: done.length ? done : undefined, baseFix: baseFix || undefined, wait: c.WAIT_SECS })}
${done.length ? 'Drop the " --done ..." part on every later run.\n' : ''}While it prints "wait": true, run it again: at most ${calls} runs in total. Do nothing else.
Return the fields of the last output that are in your schema (lane, grant, prev_line, retried, done, wait, stop, drain, skipped, waiting_owner, waiting_on), copied exactly; leave out every field it does not print.`
}

export function workerStartPrompt(c: RunConfig) {
  return `${BOOKKEEPING} Run only this Bash command (timeout 600000), copied exactly: ${lw.releaseWorker(c, { worker: c.TRACK, epoch: c.EPOCH })}
Return lines [] and released set to the "released" list of the JSON it printed (an empty list stays empty). If you did not run it, leave released out.`
}

// The finals to deliver and the lanes to record with --record-only (it claims nothing).
const reportSteps = (c: RunConfig, o: { finals?: readonly Final[], done?: readonly string[] }) => [
  ...(o.finals || []).map(f => finalLine(c, f)),
  ...((o.done || []).length ? [lw.claim(c, { worker: c.TRACK, epoch: c.EPOCH, retry: c.RETRY.length ? c.RETRY : undefined, done: o.done, recordOnly: true, wait: 0 })] : []),
]

// A lane of a worker ends while that worker's long claim is still polling: this agent delivers the
// final and records the lane (--record-only) at once instead of after the claim returns. It never
// claims: a second claim next to the one in flight could be granted the same lane twice.
export function laneReportPrompt(c: RunConfig, o: { finals?: readonly Final[], done?: readonly string[] }) {
  const steps = reportSteps(c, o)
  return `${BOOKKEEPING} Run only these Bash commands, in this order, each once in its own Bash call (timeout 600000), copied exactly:
${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}
${(o.done || []).length ? 'Return lines [] and recorded set to the "recorded" value of the JSON the last command printed. If you did not run the last command, leave recorded out.' : 'Return lines [].'}`
}

// The worker's last coordinator agent: the finals not delivered yet, the lanes finished since the
// last claim (--record-only), the release of every claim this worker still holds (a lane claimed
// whose answer was lost or never started: it would stay open under an ended worker, and other workers
// would wait on it and its conflicts until a relaunch; the lanes just recorded are done and stay), then
// finish-track.
export function workerFinishPrompt(c: RunConfig, o: { finals?: readonly Final[], done?: readonly string[] } = {}) {
  const finish = lw.finishTrack(c, { epoch: c.EPOCH, track: c.TRACK })
  const steps = [
    ...reportSteps(c, o),
    lw.releaseWorker(c, { worker: c.TRACK, epoch: c.EPOCH }),
  ]
  return `${BOOKKEEPING} Run only these Bash commands, in this order, each once in its own Bash call (timeout 600000), copied exactly:
${[...steps, finish].map((s, i) => `${i + 1}. ${s}`).join('\n')}
Return lines [] and finished set to the "finished" value of the JSON the last command printed. If you did not run the last command, leave finished out.`
}

// The run-wide stop a preflight or a failing broker issues; the answer echoes the "stop" lw stop printed.
export function stopPrompt(c: RunConfig) {
  return `${BOOKKEEPING} Run only this Bash command (timeout 600000), copied exactly: ${lw.stop(c)}
Return lines [] and stop set to true if the JSON it printed has "stop": true. If you did not run it, leave stop out.`
}
