// ---------------------------------------------------------------------------
// Prompts: small coordination agents
// ---------------------------------------------------------------------------
import { EPOCH, MB, RETRY, RUN, TRACK, TRACKS, WAIT_CALLS, sq } from '../context.ts'

export function watchPrompt(L: any, drain: any) {
  return `You are a mailbox watcher. Run only ${drain ? 'these commands, each' : 'this command'} in one Bash call with timeout 600000, copied exactly; do nothing else:
${drain ? `1. ${MB} drain --run ${RUN} --lane ${L.slug} --box review --kinds no_change,blocked   (discards answers left from an earlier run)
2. ` : ''}${MB} recv --run ${RUN} --lane ${L.slug} --box review --peek --wait 570
While its output has "timeout": true and no "stop", run it again: at most ${WAIT_CALLS} recv runs in total.
Return the last output: messages (seq, kind, and data re-encoded as a JSON string), timeout, stop.`
}

export function deliverFinalPrompt(L: any, data: any) {
  return `Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else; then return messages [], timeout true:
${MB} send --run ${RUN} --lane ${L.slug} --box impl --kind final --once --data '${sq(data)}' --set status=${data.reason}`
}

export function retryDrainPrompt(L: any) {
  return `Run only these commands, in one Bash call with timeout 600000, copied exactly, and return lines []:
${MB} drain --run ${RUN} --lane ${L.slug} --box impl --kinds final --history ; ${MB} drain --run ${RUN} --lane ${L.slug} --box review --kinds no_change,blocked`
}

export function statusPrompt() {
  return `Run exactly this Bash command (timeout 600000) and return its "lines" array verbatim: ${MB} status --run ${RUN}`
}

export function barrierPrompt(wi: any, finish: any) {
  return `You are a wave barrier. Run only these commands, each in its own Bash call with timeout 600000, copied exactly:
1. ${MB} barrier --run ${RUN} --epoch ${EPOCH} --wave ${wi} --track ${TRACK} --tracks ${TRACKS.join(',')} --wait 570
   While it prints "passed": false without "stop", run it again: at most 30 runs.
${finish ? `2. If it passed: ${MB} finish-track --run ${RUN} --epoch ${EPOCH} --track ${TRACK}\n` : ''}Return passed, stop and lines from the last barrier output (lines verbatim; empty if absent).`
}

// Worker role: claim lanes from the dependency graph. --done reports the lanes this worker finished
// since its last claim (engine-only outcomes such as failed or skipped reach the state that way).
export function claimPrompt(done: any, calls: any, recordOnly: any, holding?: any) {
  const cmd = `${MB} claim --run ${RUN} --worker ${TRACK} --epoch ${EPOCH}${RETRY.length ? ' --retry ' + RETRY.join(',') : ''}${recordOnly ? '' : ` --holding ${(holding || []).join(',') || '-'}`}`
  if (recordOnly) return `Run only this Bash command (timeout 600000), copied exactly, once, and return its output fields:
${cmd} --done ${done.join(',')} --record-only --wait 0`
  return `You are a lane claimer. Run only this Bash command (timeout 600000), copied exactly:
${cmd}${done.length ? ` --done ${done.join(',')}` : ''} --wait 570
${done.length ? 'Drop the " --done ..." part on every later run.\n' : ''}While it prints "wait": true, run it again: at most ${calls} runs in total. Do nothing else.
Return the fields of the last output that are in your schema (lane, prev_line, retried, done, wait, stop, drain, skipped, waiting_owner), copied exactly.`
}

export function workerStartPrompt() {
  return `Run only this Bash command (timeout 600000), copied exactly, and return its "lines" array verbatim (empty if absent): ${MB} release-worker --run ${RUN} --worker ${TRACK} --epoch ${EPOCH}`
}

export function workerFinishPrompt() {
  return `Run only this Bash command (timeout 600000), copied exactly, and return lines []: ${MB} finish-track --run ${RUN} --epoch ${EPOCH} --track ${TRACK}`
}
