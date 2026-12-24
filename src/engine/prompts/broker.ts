// Prompts: the brokers' take, helper, deliver and merge agents.
import { BRANCH, LANE_DIR, fill, issuesText, laneGates, prNumberNote, type RunConfig } from '../context.ts'
import { CLOSING_GATE } from '../../shared/names.ts'
import { lw } from '../lw.ts'
import { BOOKKEEPING } from './coord.ts'
import { DELIVER_WRITES, HELPER_READS } from '../../shared/protocol.ts'
import { SCRATCH } from './common.ts'

// One take agent polls up to TAKE_CALLS times (WAIT_SECS each) before it returns, so an idle broker
// pays one agent's context per TAKE_CALLS x WAIT_SECS instead of one per poll. --ack names the ids the
// workflow received from the last take that returned events; any other id that take delivered was
// lost by its poller and is served again. `once` is the single short take that confirms a STOP.
// `retake`: the ids this broker received but could not answer, put back with --requeue-ids.
// `helpers` (the merger, while it runs no helper broker): the take also returns "helpers": true when
// a helper request waits, and the merger starts the helper broker.
export function takePrompt(c: RunConfig, broker: any, first: any, once: any, acked: any, retake: readonly string[], helpers = false) {
  const { TAKE_CALLS } = c
  const cmd = lw.take(c, {
    broker, epoch: c.EPOCH, tracks: c.TRACKS,
    ack: first ? undefined : ((acked || []).join(',') || '-'),
    requeueIds: retake.length ? retake : undefined,
    helpers: !once && helpers,
    wait: once ? 5 : c.WAIT_SECS,
  })
  if (once) return `You are a request poller. Run only this Bash command (timeout 600000), copied exactly, exactly once:
${cmd}
Return the events (id, type, from only), timeout and stop fields it printed. Never return a field the command did not print.`
  return `You are a request poller. Run only this Bash command (timeout 600000), copied exactly:
${cmd}${first ? '\nOn the FIRST run only, append " --requeue" to it.' : ''}
While it prints "events": [] with "timeout": true and no "stop": true, run it again: at most ${TAKE_CALLS} runs in total. Do nothing else between runs.
As soon as a run prints a non-empty "events" list, stop polling and return at once: never run the command again after that.
Return the events (id, type, from only), timeout${helpers ? ', stop and helpers' : ' and stop'} fields of the last run.`
}

export function helperPrompt(c: RunConfig, ev: any) {
  const { RUNDIR, HELPERS_DEF } = c
  const file = `${RUNDIR}/requests/taken/${ev.id}.json`
  const h = HELPERS_DEF[ev.type] || {}
  // Per request: two helpers of one lane can run at once.
  const scratch = SCRATCH(c, String(ev.from).split('/')[0], ev.id)
  return `Helper request ${ev.id} from ${ev.from}. ${HELPER_READS} ${file} with the Read tool; its "question" field is your task and its "worktree" field is the requester's worktree. ${fill(c, h.task) || `You are the ${ev.type} helper: ${fill(c, h.describe)} Work read-only: never edit, commit or push.`}
${scratch}
Your final message is delivered verbatim to the requester: lead with the answer, cite file:line evidence, say what is confirmed versus inferred.`
}

export function deliverPrompt(c: RunConfig, id: any, text: any) {
  const { RUNDIR } = c
  const path = `${RUNDIR}/answers/${id}.md`
  return `${DELIVER_WRITES} ${path}.tmp with exactly the text between the markers (not the markers), then run (Bash) mv ${path}.tmp ${path} . Do nothing else. Return written: true only if the mv succeeded.
<<<ANSWER
${text}
ANSWER>>>`
}

// how: 'merge' (land the lane), 'gate' (an owner lane's reviewer asks: run every gate but the owner's,
// never merge, answer ready; a PR that already landed is answered merged and recorded, a closed one
// merge_blocked), 'owner' (the owner approved: no lane agent waits on the answer).
export function mergePrompt(c: RunConfig, ev: any, L: any, how = 'merge') {
  const { BASE, GATES, GH_REPO, LOCAL, MB, MODE, ROOT, RUNDIR, T, UPDATE_BRANCH } = c
  const file = `${RUNDIR}/requests/taken/${ev.id}.json`
  const slug = L.slug
  const branch = BRANCH(c, L)
  const D = LANE_DIR(c, slug)
  const gates = laneGates(c, L).filter((n: any) => how !== 'gate' || GATES.find((g: any) => g.name === n).kind !== 'owner-approval')
    // Last, so it reads the PR right before the merge.
    .concat(LOCAL || laneGates(c, L).includes(CLOSING_GATE) ? [] : [CLOSING_GATE])
  const landing = how === 'gate' ? 'gate' : LOCAL ? 'local' : MODE === 'pr-only' ? 'pr-only' : 'squash'
  const statuses = (landing === 'gate' || landing === 'pr-only' ? (LOCAL ? ['ready'] : ['ready', 'merged']) : ['merged']).concat(['conflict', 'ci_failed'], LOCAL ? [] : ['threads_open'], ['awaiting_owner', 'head_moved', 'merge_blocked', 'retry']).join('|')
  // An owner-approved lane lands by merging, or, in a pr-only run, by ending ready with its PR open.
  const landed = landing === 'pr-only' ? 'ready' : 'merged'
  const ownerNote = how === 'owner' ? `
This request came from the owner's approval (${slug}/owner): no lane agent waits on your answer, so you record the outcome yourself. ${landed === 'ready' ? `If you answer ready, also run ${lw.state(c, { lane: slug, set: ['status=ready', 'head=<head>'] })} : the lane is finished, its PR stays open, gated and approved. ` : ''}If you answer anything but ${landed === 'ready' ? 'ready or merged' : landed}, also run ${lw.state(c, { lane: slug, set: ['status=awaiting_owner', "'notes=<status>: <notes, without quotes, backticks or $>'"] })} so the lane shows what is left (a fix, then a new approval).` : ''
  const gateCmd = lw.gate(c, { lane: slug, pr: LOCAL ? undefined : '<pr>', head: '<head>', gates, broker: 'merge', wait: c.WAIT_SECS })
  // About two hours of pending CI (12 runs of 570 s before waitSecs), capped below lw-merge's 150 turns.
  const gateRuns = Math.min(120, Math.ceil(6840 / c.WAIT_SECS))
  // The gates can wait about two hours: a PR merged or closed by hand meanwhile is answered for what it is now.
  const prNow = `run pr-state again: if it now prints "merged": true (someone merged the PR while the gates ran), do what step 1 says for a merged PR; if it prints "state": "closed" with "merged": false, answer merge_blocked with notes "PR closed without merging"`
  const recheck = `Before you answer, ${prNow}. `
  const gateStep = gates.length
    ? `Gates (${gates.join(', ')}): ${gateCmd} ; while it prints state pending, run it again (at most ${gateRuns} runs, about ${Math.round(gateRuns * c.WAIT_SECS / 60)} min). On state pass go on.${LOCAL ? '' : ` Before any other answer from this step, ${prNow}.`} Still pending after the last run: answer retry. state error: run it once more, then answer retry. Any other state (a gate did not pass), by the failing gate's kind (field "kind"; its name is "gate", details in "result"):
   - kind owner-approval (state awaiting_owner): the lane needs the owner's approval of this head and has none: answer awaiting_owner with the gate's notes.
   - kind local: a local check failed. If its file (result.file) shows an infrastructure failure (the setup failed, a timeout, a missing tool) and you have not rerun it yet, run the gate command once more with --rerun added. Otherwise answer ci_failed with file = result.file and head = the head.
   - kind threads: answer threads_open with notes = each open thread's where and url.${LOCAL ? '' : `
   - kind ${CLOSING_GATE}: merging would close an issue the lane must leave open: answer threads_open with notes = result.notes.`}
   - kind ci, state base_red (the failed checks are red on ${BASE} too): do not run the answer command, rerun nothing and write no file; return status base_red, answered false, notes = result.notes. The request stays open and is served again once ${BASE} is green.
   - kind ci, state fail: list the failing jobs and read their logs (gh run view <run-id> -R ${GH_REPO} --log-failed | tail -n 200). It is a flake only if the failing test has an open flaky-test issue (gh api -X GET search/issues -f q='repo:${GH_REPO} is:issue is:open flaky <TestName>') or a run of one ${BASE} commit both passed and failed it (failing on ${BASE} too is not a flake); then rerun the failed jobs once (gh run rerun <run-id> -R ${GH_REPO} --failed), comment the test name on that issue (or file one), and run the gates again. Otherwise write ${D}/ci/c<next number>.md (create the directory if needed) with the head sha, each failing check, the failing test names and about 40 log lines per failure, and answer ci_failed with file = that path and head = the sha. Checks listed in result.base_red fail on ${BASE} too: say so in that file. result.stale_base: those checks ran while ${BASE} was red and it is green again: first rerun their failed jobs once (gh run rerun <run-id> -R ${GH_REPO} --failed) and run the gates again, with no issue and no file. Checks that never start or fail for GitHub Actions infrastructure reasons (cancelled, queued > 30 min, runner errors) twice in a row: answer retry with notes "ci outage".${T.merge ? '\n   ' + fill(c, T.merge, L) : ''}`
    : 'Gates: this lane has none; go on.'
  const about = [`branch ${branch}`].concat(issuesText(L) ? [issuesText(L)] : []).join(', ')
  const prField = LOCAL ? '' : ` In the steps below, ${prNumberNote(L)}: that "pr" field.`
  // What a merged lane leaves behind: its branch, and issues that did not auto-close.
  const closeIssues = `confirm every "Closes" issue is closed (gh api repos/${GH_REPO}/issues/<issue> --jq .state; close any that did not auto-close, commenting the merge SHA)`
  const cleanup = `git -C ${ROOT} push origin --delete ${branch} (if the remote refuses, note it and go on); ${closeIssues}`
  const readyCmd = `gh pr ready <pr> -R ${GH_REPO}; where GraphQL is refused, gh api -X POST repos/${GH_REPO}/pulls/<pr>/ccr/ready_for_review`
  const head = `You are the ${LOCAL ? 'merge' : 'CI and merge'} agent for lane "${slug}" (${about}) in ${GH_REPO}. Read the request file ${file} with the Read tool: its "question" field is a JSON object {"pr": <number>, "head": "<sha the reviewer or the owner approved>"}.${prField} ${how === 'gate' ? `The lane passed review; it lands only on the owner's explicit approval, so you never merge it: run its gates and answer ready when they pass${LOCAL ? '' : ' (or merged, if the PR already landed: step 1)'}.` : how === 'owner' ? 'The owner explicitly approved this head; the user authorized merging owner-approved lanes by starting the run.' : `The lane passed review with no action required, and the user explicitly authorized ${MODE === 'pr-only' ? 'gating' : 'merging'} lanes that passed this review loop by starting the run.`} Be mechanical: you never edit code, never resolve conflicts and never run tests yourself (the gates run the checks).
Every Bash call to ${MB} uses timeout 600000${LOCAL ? '' : '; every gh call uses timeout 300000 and up to two retries on HTTP 401 or a network error'}. You answer exactly once, at the end, with:
  ${lw.answer(c, { id: ev.id, text: "'<json object>'" })}
where the object is {"status":"${statuses}","merge_sha":"","file":"","head":"","notes":""} (no single quotes inside).${ownerNote}
${SCRATCH(c, slug, 'merge')}`
  // updateBranch 'required': merge a branch that is only behind, and update it when GitHub asks to.
  const required = UPDATE_BRANCH === 'required'
  const update = `gh api -X PUT repos/${GH_REPO}/pulls/<pr>/update-branch -f expected_head_sha=<head>, then pr-state again until the head changes (at most 5 tries, ${lw.pause(c, { secs: 20 })} between them), then go back to step 1 for the new head, which must pass its check. A 422 whose message names a merge conflict: answer conflict with that message in notes.`
  const updateStep = required
    ? `2. Update: only when GitHub needs it, never for behind_by alone. It needs it when pr-state shows "mergeable_state": "behind"${landing === 'squash' ? ', or when the merge call of step 4 says so' : ''}: ${update} "mergeable_state": "dirty": the branch conflicts with the base: answer conflict. "unknown" or null (GitHub is still computing it): ${lw.pause(c, { secs: 20 })} , then pr-state again (at most 5 tries, then continue). Anything else: continue without an update, even when behind_by > 0.`
    : `2. Update: only when pr-state shows behind_by > 0: ${update} behind_by 0: continue.`
  // Comes before the refusal rules: GitHub refuses an out-of-date branch like other branch protection.
  const outdated = required
    ? ` Before you apply the next two rules to a failed merge call: if that pr-state shows "mergeable_state": "dirty", answer conflict. If it shows behind_by > 0 and either "mergeable_state": "behind" or the error says the head branch is not up to date or out of date, GitHub needs the update: run step 2's update-branch call now, whatever mergeable_state reads, and go on from step 1 (these count in the same at most 3 times).`
    : ''
  if (LOCAL) return `${head}
This run is local: no remote, no PR. The lane branch ${branch} lives in ${ROOT}; it lands on the local branch ${BASE}.
1. Head check: git -C ${ROOT} rev-parse refs/heads/${branch} must print the requested head; anything else: answer head_moved with head = what it printed.
2. ${gateStep}
3. ${landing === 'gate' ? 'Never merge: answer ready with head = the head and notes = the gate results (one line per gate).' : `Merge: ${lw.localMerge(c, { lane: slug, head: '<head>', message: `'<one line: what the lane did> (lane ${slug})'` })} . It prints status merged (with merge_sha; it also records the lane as merged), conflict (with files: answer conflict with them in notes), head_moved, merge_blocked or retry; answer the same.`}
Return: status, answered (true once the answer command printed "written": true), merge_sha, notes.`
  return `${head}
PR state comes from a compact command (use it instead of polling gh pr view):
  ${lw.prState(c, { pr: '<pr>' })}   -> {state, merged, merge_sha, draft, head, mergeable_state, behind_by}
1. Head check (the requested head is always the one in the request file): ${lw.prState(c, { pr: '<pr>' })}. If pr-state prints "merged": true (the PR is already merged), ${landing === 'squash'
    ? "it landed without this request (an earlier merge agent merged it and stopped before answering, or someone merged it by hand): do step 5's checks and answer merged with its merge SHA."
    : `it landed without this request: ${MODE === 'pr-only' ? closeIssues : cleanup}; run ${lw.state(c, { lane: slug, set: ['status=merged', 'merge_sha=<sha>'] })} and answer merged with its merge SHA.`} If it prints "state": "closed" with "merged": false (closed without merging), answer merge_blocked with notes "PR closed without merging". If the PR head is the requested head, continue. Otherwise run ${lw.headCheck(c, { lane: slug, approved: '<requested head>', pr: '<pr>' })} : it reads the PR head itself and prints it as "head". "ok": true means that head is the requested head plus clean branch updates of the base (nothing anyone has to review), so continue with it. A result with "unknown" (a commit was not found: a mistyped SHA or a failed fetch) or with "error" compared nothing and is never head_moved: run pr-state and head-check again, copying the requested head from the request file (at most 3 head-check runs; still so: answer retry with its reason or error in notes). Any other "ok": false is a push the reviewer has not seen: answer head_moved with head = the head it printed and notes = its reason.
${updateStep}
3. ${gateStep}
4. ${landing === 'gate'
    ? `Never merge. ${recheck}Otherwise answer ready with head = the head that passed the gates and notes = the gate results (one line per gate).`
    : landing === 'pr-only'
    ? `This run leaves PRs open (pr-only): never merge. ${recheck}Otherwise, if the PR is a draft, mark it ready (${readyCmd}), and answer ready with head = the head that passed the gates. One exception comes before that answer: if the ${CLOSING_GATE} gate printed "merge_args", a merge by hand with the default message would close an issue, so warn whoever merges, on the PR (gh api repos/${GH_REPO}/issues/<pr>/comments -f body='<that gate\'s notes, without quotes, backticks or $>'), and put the same text in the answer's notes.`
    : `Merge: never edit the PR title or body (its Closes/Part of lines are the implementation agent's decision). If the PR is a draft, mark it ready (${readyCmd}). gh api -X PUT repos/${GH_REPO}/pulls/<pr>/merge -f merge_method=squash -f sha=<the head that passed the gates> (if the ${CLOSING_GATE} gate printed "merge_args", append them to this call exactly) . "Head branch was modified"${required ? '' : ' or "not up to date"'}: back to step 1, still with the requested head (at most 3 times; after that, answer retry with the error in notes). If the merge call fails for any reason, first run pr-state again: if it now prints "merged": true (someone merged the PR while the gates ran), go to step 5; if it prints "state": "closed" with "merged": false, answer merge_blocked with notes "PR closed without merging".${outdated} If the permission system denies the merge call itself (the tool call is refused, or the merge endpoint answers 403/405 for permissions or branch protection: a required review or status check, a rule, a protected branch, a merge method not allowed), do not try another route: answer merge_blocked with notes "merge refused: <the error, without quotes, backticks or $>". Any other failure with the PR still open (none of the above): answer retry with the error in notes.
5. After the merge: the merge SHA from pr-state; ${cleanup}; ${lw.state(c, { lane: slug, set: ['status=merged', 'merge_sha=<sha>'] })} ; answer merged with merge_sha.`}
Return: status, answered (true once the answer command printed "written": true), merge_sha, notes.`
}

// The marker a broker leaves when it ends on its own at the Workflow's agent limit: lw status lists
// it until the broker is relaunched (its first take clears it). The reason carries no single quote.
export function retirePrompt(c: RunConfig, broker: string, reason: string) {
  return `${BOOKKEEPING} Run only this Bash command (timeout 600000), copied exactly: ${lw.retire(c, { broker, reason })}
Return lines [] and retired set to the "retired" value of the JSON it printed. If you did not run it, leave retired out.`
}
