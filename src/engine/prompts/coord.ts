// ---------------------------------------------------------------------------
// Prompts: small coordination agents
// ---------------------------------------------------------------------------
import type { RunConfig } from '../context.ts'
import { lw } from '../lw.ts'

export function watchPrompt(c: RunConfig, L: any, drain: any) {
  return `You are a mailbox watcher. Run only ${drain ? 'these commands, each' : 'this command'} in one Bash call with timeout 600000, copied exactly; do nothing else:
${drain ? `1. ${lw.drain(c, { lane: L.slug, box: 'review', kinds: ['no_change', 'blocked'] })}   (discards answers left from an earlier run)
2. ` : ''}${lw.recv(c, { lane: L.slug, box: 'review', peek: true, wait: 570 })}
While its output has "timeout": true and no "stop", run it again: at most ${c.WAIT_CALLS} recv runs in total.
Return the last output: messages (seq, kind, and data re-encoded as a JSON string), timeout, stop.`
}

export function deliverFinalPrompt(c: RunConfig, L: any, data: any) {
  return `Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else; then return messages [], timeout true:
${lw.send(c, { lane: L.slug, box: 'impl', kind: 'final', once: true, data, set: [`status=${data.reason}`] })}`
}

export function retryDrainPrompt(c: RunConfig, L: any) {
  return `Run only these commands, in one Bash call with timeout 600000, copied exactly, and return lines []:
${lw.drain(c, { lane: L.slug, box: 'impl', kinds: ['final'], history: true })} ; ${lw.drain(c, { lane: L.slug, box: 'review', kinds: ['no_change', 'blocked'] })}`
}

export function statusPrompt(c: RunConfig) {
  return `Run exactly this Bash command (timeout 600000) and return its "lines" array verbatim: ${lw.status(c)}`
}

export function barrierPrompt(c: RunConfig, wi: any, finish: any) {
  return `You are a wave barrier. Run only these commands, each in its own Bash call with timeout 600000, copied exactly:
1. ${lw.barrier(c, { epoch: c.EPOCH, wave: wi, track: c.TRACK, tracks: c.TRACKS, wait: 570 })}
   While it prints "passed": false without "stop", run it again: at most 30 runs.
${finish ? `2. If it passed: ${lw.finishTrack(c, { epoch: c.EPOCH, track: c.TRACK })}\n` : ''}Return passed, stop and lines from the last barrier output (lines verbatim; empty if absent).`
}

// Worker role: claim lanes from the dependency graph. --done reports the lanes this worker finished
// since its last claim (engine-only outcomes such as failed or skipped reach the state that way).
export function claimPrompt(c: RunConfig, done: any, calls: any, recordOnly: any, holding?: any) {
  const retry = c.RETRY.length ? c.RETRY : undefined
  if (recordOnly) return `Run only this Bash command (timeout 600000), copied exactly, once, and return its output fields:
${lw.claim(c, { worker: c.TRACK, epoch: c.EPOCH, retry, done, recordOnly: true, wait: 0 })}`
  return `You are a lane claimer. Run only this Bash command (timeout 600000), copied exactly:
${lw.claim(c, { worker: c.TRACK, epoch: c.EPOCH, retry, holding: (holding || []).join(',') || '-', done: done.length ? done : undefined, wait: 570 })}
${done.length ? 'Drop the " --done ..." part on every later run.\n' : ''}While it prints "wait": true, run it again: at most ${calls} runs in total. Do nothing else.
Return the fields of the last output that are in your schema (lane, prev_line, retried, done, wait, stop, drain, skipped, waiting_owner), copied exactly.`
}

export function workerStartPrompt(c: RunConfig) {
  return `Run only this Bash command (timeout 600000), copied exactly, and return its "lines" array verbatim (empty if absent): ${lw.releaseWorker(c, { worker: c.TRACK, epoch: c.EPOCH })}`
}

export function workerFinishPrompt(c: RunConfig) {
  return `Run only this Bash command (timeout 600000), copied exactly, and return lines []: ${lw.finishTrack(c, { epoch: c.EPOCH, track: c.TRACK })}`
}

// The run-wide stop a preflight or a failing broker issues.
export function stopPrompt(c: RunConfig, reportStop: boolean) {
  return `Run only this Bash command (timeout 600000), copied exactly, and return lines []${reportStop ? ' and stop true if it printed "stop": true' : ''}: ${lw.stop(c)}`
}
