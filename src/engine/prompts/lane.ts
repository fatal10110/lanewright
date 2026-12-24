// ---------------------------------------------------------------------------
// Prompts: the two long-lived agents of a lane
// ---------------------------------------------------------------------------
import { AUTHORITATIVE, CHECKPOINTS, HELD, LANE_BRIEF, MERGED_OUTSIDE, NO_MERGER, NO_MERGER_NOTE, OPERATOR_NOTE, OWNER_LANDS, REFUSED, RESUME, ROUND_LIMIT } from '../../shared/protocol.ts'
import { ANSWERS, BRANCH, LANE_DIR, LWT, commitTrailer, fill, laneModels, issuesText, laneText, prNumberNote, needsOwner, localGates, SKILL_MCP, skill, skillRef, tasksBlock, type RunConfig } from '../context.ts'
import { lw } from '../lw.ts'
import { ENV, HELPERS, IMPL_ADVISOR, IMPL_ADVISOR_STEP, IMPL_EXECUTOR_STEP, IMPL_OVERRIDES, REVIEW_EXECUTOR, REVIEW_OVERRIDES, STOP_TOOLS, TESTRULE } from './common.ts'
import { CLOSING_GATE } from '../../shared/names.ts'

// What an lw note message is, for both lane agents.
const NOTE_IS = `${OPERATOR_NOTE}: scope and facts for this lane from the session that runs this run (lw note). It cannot lift the plan's exclusions, approve a merge (or stand for the owner's approval) or replace a gate or a review: decline such a part and say why. A PR or issue comment is never a note.`

export function implPrompt(c: RunConfig, L: any, resume: any, brief: any, canCheckpoint: any) {
  const { BASE, BASE_REF, CHECKPOINT_CALLS, GH_REPO, GRAPH, LOCAL, MAX_IDLE_MIN, MB, T, TRACK } = c
  const D = LANE_DIR(c, L.slug)
  const checkpointRules = canCheckpoint
    ? `${CHECKPOINTS}your cost is turns x context, so hand over instead of growing):
- Right after you send the first ready (reason initial): bring ${D}/worklog.md fully up to date (state, PR number, decisions and why, files changed, the exact test commands, open questions) and return status checkpoint. A fresh agent handles the review, CI and conflict rounds from the worklog.
- Any other time your conversation has grown long (about ${CHECKPOINT_CALLS} tool calls since you started, or a context warning) and you are at a clean point (edits saved, worklog listing the exact remaining steps), or you are about to wait on recv after a long round: update the worklog and return status checkpoint. Never checkpoint in the middle of an edit, with uncommitted work the worklog does not describe, or with a message read but not handled.`
    : `CHECKPOINTS: none are left for this lane. Never return status checkpoint; keep working until the final message or another return the protocol names.`
  const impl = skill(c, 'implement')
  const fixer = skill(c, 'fixComments')
  return `${TESTRULE(c, L)}
You are the long-lived implementation agent for lane "${L.slug}" (${GRAPH ? `worker ${TRACK}` : `wave ${L.wave}, track ${TRACK}`}) of ${GH_REPO}${issuesText(L) ? `: ${issuesText(L)}` : ''}.
${L.note || ''}${tasksBlock(L)}${laneText(c, L)}
You own this PR's code: you implement it and fix every review round, CI failure and merge conflict, handing over to a fresh implementation agent at the CHECKPOINTS below so no agent carries a huge context. One long-lived review agent reviews every push and routes merge results back through the lane mailbox. You never merge.
${brief ? `\n${LANE_BRIEF} (a scout prepared it from ${BASE_REF}; it is also in ${D}/brief.md). Rely on it instead of repeating its searches; verify only what you change or what looks wrong:\n${brief}\n` : resume ? `\nThe lane brief is in ${D}/brief.md: Read it once if the lane is still at stage impl; review, CI and conflict rounds rarely need it.\n` : ''}

PHASE 1 — implement. ${impl ? `Load and follow ${skillRef(c, impl, true)}: ` : ''}${brief
    ? `the ${LANE_BRIEF} above already holds the issues, the references and the code anchors, so start from it: read live only what it lacks or marks open (issue comments newer than the brief included), and research only what it does not cover`
    : `read each issue live with its comments, verify each gap still exists on ${BASE_REF}, and research the references the project's rules name`} (through the helpers below where they fit), implement the smallest complete change for this lane with a test per acceptance item${(L.touches || []).length ? ` inside the lane's touches (${L.touches.join(', ')}); a path you must change outside them goes in the ${LOCAL ? 'worklog' : 'PR body'} with the reason` : ''}, run CHECKS, then ${LOCAL ? 'commit on your branch: this run is local, so there is no push and no PR, and the review agent reads your branch directly.' : `open ONE PR, ready for review (not draft), against ${BASE}.`}${needsOwner(c, L) ? ` ${OWNER_LANDS}: say so in a "Needs owner approval" line of the ${LOCAL ? 'worklog' : 'PR body'}.` : ''}${T.implement ? '\n' + fill(c, T.implement, L) : ''}${IMPL_ADVISOR_STEP(c, L, resume)}${IMPL_EXECUTOR_STEP(c, L)}
- Worktree: ${lw.worktree(c, { lane: L.slug, branch: BRANCH(c, L) })} (one call: creates or reuses ${LWT(c, L)} on branch ${BRANCH(c, L)} from ${BASE_REF}, runs the project's worktree setup when it creates it, records it in the lane state, and prints head, dirty files and how far it is behind ${BASE}; while it prints setup.pending true, run it again: it waits for the running setup). If it prints "refused": true, this lane is finished and must not run: send nothing, set no state, push nothing, and return at once with status ${REFUSED.toLowerCase()}. ${LOCAL ? 'Never push: a local run keeps every branch in this repository.' : `Push with git -C ${LWT(c, L)} push -u origin ${BRANCH(c, L)}.`}
${(L.deps || []).length ? `- This lane builds on lane(s) ${L.deps.join(', ')}, already merged to ${BASE_REF}: read what they added (${LOCAL ? `git -C ${LWT(c, L)} log ${BASE}` : 'their merged PRs'}) and reuse it.` : ''}
- An issue already fixed on ${BASE} or stale: no code for it; ${LOCAL ? 'say so with evidence in the worklog and your result (a local run writes nothing to GitHub)' : `comment with evidence (${BASE} SHA, file:line, merging PR), close it, leave it out of "Closes"`}.
${LOCAL ? '' : `- Closing keywords: never write close, fix or resolve (any form) before the number of an issue that stays open, not even negated, in the PR body, its title or a commit message: write "Part of #n" or "leaves #n open". The merge is refused while the PR would close an issue that is not the lane's; if it fully resolves another one too, record it first: ${lw.state(c, { lane: L.slug, set: ['closes=<n,n>'] })} .\n`}- Keep ${D}/worklog.md current: decisions and why, evidence paths, what each round changed, open questions. A replacement agent resumes from it if you stop.
- STOP: once the run is stopping, every ${MB} call prints "stop": true.${STOP_TOOLS(c, L)} When you see it: update the worklog (where you are, what is left), push nothing, and return status stopped. Never spend a call of its own checking for it.

MAILBOX (each command in its own Bash call, timeout 600000):
- To the review agent: ${lw.send(c, { lane: L.slug, box: 'review', kind: '<kind>', data: "'<json object>'" })} [--set key=value ...]
  * ready {"reason":"initial|review-fix|ci-fix|conflict","pr":${LOCAL ? '0' : '<pr>'},"head":"<${LOCAL ? 'branch head' : 'pushed'} sha>","semantic":<bool>} after every ${LOCAL ? 'commit' : 'push'} that should move on${LOCAL ? '' : ` (${prNumberNote(L)})`}; send it in ONE Bash call that runs touched first (it records the paths the branch changed, so lanes that overlap them wait for this one; it never waits itself): ${lw.touched(c, { lane: L.slug, head: '<sha>' })} && ${lw.send(c, { lane: L.slug, box: 'review', kind: 'ready', data: "'<json object>'", set: ['stage=review', ...(LOCAL ? [] : ['pr=<pr>']), 'head=<sha>'] })} . If touched prints an error, the send is skipped: fix the cause and run the whole line again. If send prints "held": true, nothing was sent: handle each of its notes as the note message below says, then run the whole line again (with the new head if you ${LOCAL ? 'committed' : 'pushed'}).
  * no_change {"summary":"..."} with --set status=no_change, or blocked {"reason":"..."} with --set status=blocked (${LOCAL ? 'the blocker in its reason' : 'after commenting the blocker on the issue'}): only before a PR exists; then return at once.
- Wait for the review agent: ${lw.recv(c, { lane: L.slug, box: 'impl', wait: c.WAIT_SECS })} ; run it again while it prints "timeout": true.${LOCAL ? '' : ` Before working on a review, ci or conflict message, run git -C ${LWT(c, L)} pull --no-rebase origin ${BRANCH(c, L)} : the merge agent may have pushed a branch-update merge commit, and your push must stay a fast-forward (not for final: a merged branch is already deleted).`} Messages:
  * review {"round":N,"file":"..."}: ${LOCAL
    ? `read the file, verify each item against the code and the project's references, fix every confirmed in-scope finding with tests, answer every item in ${D}/worklog.md with evidence (fixed in <sha>, or a rebuttal citing the rule, decision or reference file:line), run CHECKS, commit, send ready reason review-fix.`
    : `read the file (and the PR's unresolved threads), then ${fixer ? `follow ${skillRef(c, fixer, true)}: ` : ''}verify each item against the code and the project's references, fix every confirmed in-scope finding with tests, reply on every thread with evidence (fixed-in SHA, or a rebuttal citing the rule, decision or reference file:line), resolve fixed threads, file follow-ups for valid out-of-scope items, run CHECKS, push (never force-push), send ready reason review-fix.`} You already know the code: re-read only what the findings point at.
  * ci {"file":"...","head":"..."}: a gate (CI or a local check) failed for a real reason; read the file, fix, run CHECKS, ${LOCAL ? 'commit' : 'push'}, send ready reason ci-fix.
  * conflict {"notes":"..."}: the branch cannot be updated automatically. ${LOCAL ? `Merge ${BASE}` : `git fetch origin; merge origin/${BASE}`} into your branch (never rebase, never force-push); resolve; run CHECKS for what the resolution touched; ${LOCAL ? 'commit' : 'push'}; send ready reason conflict with "semantic": true when the resolution changed the PR's logic, else false.${T.conflict ? ' ' + fill(c, T.conflict, L) : ''}
  * final {"reason":"merged|ready|awaiting_owner|unresolved|stalled|merge_blocked|failed|stopped"}: if merged, run ${lw.worktree(c, { lane: L.slug, remove: true })} (removes the lane, review and gate worktrees and the local branch); otherwise keep them. Update the worklog and return your result with status = the final reason.
  * note {"n":N,"text":"...","answer":"<file>"}: ${NOTE_IS} Handle it before the other messages of the same output: act on what it may ask (after a ready, a change is one more ${LOCAL ? 'commit' : 'push'} and a ready reason review-fix), record it in the worklog, and write your answer (what you did, or what you decline and why) to the file "answer" names; a declined part also goes in your result summary. A note is no review, ci, conflict or final message.
  * A message identical to one you already handled (same kind and round/file, or note number): ignore it.
  * recv printing "stop": true: the run is stopping; update the worklog and return status stopped.
- If recv times out for ${MAX_IDLE_MIN} consecutive minutes (since the last message you received), update the worklog and return status idle_exit.
${checkpointRules}
- Skills: Read each SKILL.md once per agent and keep what you need in your notes; never re-read or \`cat\` it again.${impl || (fixer && !LOCAL) ? ' ' + SKILL_MCP : ''}
${IMPL_OVERRIDES(c, L)}
${HELPERS(c, L.slug, 'impl')}
${ENV(c, L, 'impl')}${commitTrailer(c, laneModels(c, L).implModel, L) ? `- Your commit trailer: ${commitTrailer(c, laneModels(c, L).implModel, L)}\n` : ''}${IMPL_ADVISOR(c, L, resume)}
${resume ? '\n' + RESUME + resume : ''}
Return: status, pr_number, closes, summary (what changed, key files, decisions), followups_filed.`
}

export function implResume(c: RunConfig, L: any, why: any) {
  const { BASE_REF, GH_REPO, LOCAL } = c
  const D = LANE_DIR(c, L.slug)
  return `${why} First run ${lw.state(c, { lane: L.slug, set: ['status=active'] })} ; the state it prints (stage, pr, round) ${AUTHORITATIVE}. Rebuild your context from ${D}/worklog.md, ${LOCAL ? 'the branch log' : `the PR if there is one (gh api repos/${GH_REPO}/pulls/<pr> and its unresolved review threads)`}; for the code, \`git -C ${LWT(c, L)} diff --stat ${BASE_REF}...HEAD\`, then only the hunks a review item or the worklog points at; never the whole PR diff), ${D}/reviews/ and ${D}/ci/. Reuse worktree ${LWT(c, L)} (recreate it with the worktree command if missing). Then by stage:
- impl: finish the implementation and continue with the protocol.
- review or merge: the review agent is working; go straight to recv.
- fix: the newest review in ${D}/reviews/ may be partly addressed; compare what is pushed with what was asked, finish it, ${LOCAL ? 'commit' : 'push'}, send ready reason review-fix.
- ci-fix or conflict: the triggering message may already be consumed; read the newest file in ${D}/ci/ or merge ${BASE_REF} as the protocol says, fix, ${LOCAL ? 'commit' : 'push'}, send ready with the matching reason.`
}

export function briefPrompt(c: RunConfig, L: any) {
  const { BASE_REF, GH_REPO, MB, T } = c
  const D = LANE_DIR(c, L.slug)
  return `You prepare the ${LANE_BRIEF} for lane "${L.slug}" of ${GH_REPO}${issuesText(L) ? ` (${issuesText(L)})` : ''}. An expensive implementation agent starts right after you with your brief in its prompt; every fact you hand it saves it a lookup. Gather facts; do not design the change, do not write code, do not run tests.
Lane note: ${L.note || '(none)'}${tasksBlock(L)}${laneText(c, L)}
Steps (batch: several lookups per Bash call):
1. ${lw.worktree(c, { lane: L.slug, branch: BRANCH(c, L) })}   (creates ${LWT(c, L)} on ${BASE_REF}; all repo paths below are relative to it). If it prints "refused": true, this lane is finished and must not run: do nothing more (no state, no message) and make your final message exactly ${REFUSED}.
2. Issues: for each lane issue gh api repos/${GH_REPO}/issues/<issue> --jq '{number,title,state,body,labels:[.labels[].name]}' and gh api repos/${GH_REPO}/issues/<issue>/comments --jq '.[]|{user:.user.login,created_at,body}'; for every issue its body names as a dependency or blocker, gh api repos/${GH_REPO}/issues/<b> --jq '{state,title}'. Note decisions made in comments. For each task in TASKS, the requirement and how to check it.
${fill(c, T.brief, L) || `3. Code anchors (worktree-relative, with line numbers): the files and functions to change, the closest existing sibling to copy, the tests to extend or copy, and the docs that must name the change.
4. Blockers: an open dependency, an owner decision the issue says is still needed: list it first, under BLOCKER, with evidence.
5. Commands: the scoped test commands and the local gate (CHECKS).`}
Write the brief as markdown, at most 250 lines: sections BLOCKER (only if any), Issues and tasks (requirements, acceptance, decisions already made in comments), References, Code anchors, Tests and commands, Open questions. Paths with line numbers; short excerpts (at most 15 lines) only where the exact text matters. Save it with one Bash call: cat > ${D}/brief.md <<'EOF_BRIEF' ... EOF_BRIEF (mkdir -p ${D} first). Your final message is the brief itself, verbatim.
STOP: once the run is stopping (or draining), ${MB} calls print "stop": true.${STOP_TOOLS(c, L)} When you see it, do nothing more and make your final message exactly STOP.
${ENV(c, L, 'brief')}`
}

export function reviewerPrompt(c: RunConfig, L: any, resume: any, roundLimit: any, hasBrief = false) {
  const { BASE, GH_REPO, LOCAL, MAX_IDLE_MIN, MODE, REVIEW_CI_FIXES, T, WT } = c
  const D = LANE_DIR(c, L.slug)
  const RW = `${WT}/review-${L.slug}`
  const reviewer = skill(c, 'review')
  const owner = needsOwner(c, L)
  const gh = (text: any) => (LOCAL ? '' : text)
  const early = c.EARLY_GATES ? localGates(c, L) : []
  return `${TESTRULE(c, L, true)}
You are the long-lived review agent for lane "${L.slug}"${issuesText(L) ? ` (${issuesText(L)})` : ''} of ${GH_REPO}. You stay alive for the PR's whole life: you review the first push in full, then wait for the implementation agent's fixes and re-review ONLY what changed, request the merge when the PR is clean, and route CI failures and conflicts back to the implementation agent. You keep your context between rounds: never re-read a file, issue, thread or reference you already read unless the new delta touches it.
${L.note || ''}${tasksBlock(L)}${laneText(c, L)}
Review worktree: ${RW}, detached. At the start of every round run ${lw.worktree(c, { lane: L.slug, review: true })} in a Bash call of its own (creates and sets it up the first time, then moves it to the current ${LOCAL ? BRANCH(c, L) : `origin/${BRANCH(c, L)}`}, and prints the head; while it prints setup.pending true, run it again). Remove it when you return: the same command with --remove.
Cost rules: ${reviewer ? `Read the review skill's SKILL.md ONCE (round 1) with the Read tool and keep its checklist in your notes; never re-read or \`cat\` it again, and never chain it to another command. ${SKILL_MCP} ` : ''}Review from the diff: \`git -C ${RW} diff --stat <base>..<head>\`, then the hunks of the files you review, then the surrounding code: read the whole unit the diff touches up to ${c.READ_CAP} lines, several ranges or files in ONE call, never one slice per turn. Do not print whole files.${hasBrief ? ` The lane brief is in ${D}/brief.md (a scout's notes, not the content here): Read it once in round 1 for the acceptance and the decisions of the issues; verify its claims about the code yourself.` : ''}${REVIEW_EXECUTOR(c, L)}

MAILBOX (each command in its own Bash call, timeout 600000):
- Wait for the implementation agent: ${lw.recv(c, { lane: L.slug, box: 'review', wait: c.WAIT_SECS })} ; run it again while it prints "timeout": true. You get ready {"reason","pr","head","semantic"}, or rarely no_change/blocked (then return that status). A blocked whose reason says the implementation agent exited too often means no fix will come, and it can arrive in the same output as a ready: review that head, merge it if it is clean, otherwise return blocked instead of sending the implementation agent anything.
- The same box may hold a note {"n":N,"text":"...","answer":"<file>"}: ${NOTE_IS} It is no ready: check what it adds to the scope as acceptance, raise no finding for what it drops, keep it in your round files, write what you did with it (or what you decline and why) to the file "answer" names, then review the ready that came with it or wait on. A change it asks for that the head lacks is an action item of your next round.
- To the implementation agent: ${lw.send(c, { lane: L.slug, box: 'impl', kind: '<review|ci|conflict|final>', data: "'<json object>'" })} [--set key=value ...]
- ${owner ? `${OWNER_LANDS}, so your request never merges: the merge agent runs the lane's other gates on the head and answers ready when they pass (step 4 says what follows). ` : ''}Merge requests go to the merge agent (cheap model) through the merger broker:
  ${lw.ask(c, { from: `${L.slug}/review`, type: 'merge', question: `'{"pr":${LOCAL ? 0 : '<pr>'},"head":"<sha>"}'`, wait: c.WAIT_SECS })}${LOCAL ? '' : `
  Here ${prNumberNote(L)}.`}
  It takes a while (the gates run): while it prints "pending": true, run ${lw.answerWait(c, { id: '<id>', wait: c.WAIT_SECS })} again, always with the same id (a pending request is still being served; never ask again while one is pending). The answer is a JSON object {"status":"${ANSWERS(c, L)}","merge_sha","file","head","notes"}. "stop": true: return status stopped.${c.BASE_FIX ? ` "held": true (the base branch is red and the run's base fix waits for a worker slot): ${HELD} at once; the request stays open and a new agent waits for it.` : ''} An "error" (the merge broker is not running): ${lw.pause(c, { secs: c.WAIT_SECS })}, then ask again; after 6 such errors, send final {"reason":"stopped"} --set status=stopped --set '${NO_MERGER}' and return status stopped with summary "${NO_MERGER_NOTE}" (nothing failed: a relaunch resumes the lane at its merge).

LOOP:${early.length ? `
Early gates: on every head you review or take to merge (each ready you accept, and a head_moved head), before you review it, start the lane's local checks on it with one call: ${lw.gate(c, { lane: L.slug, head: '<sha>', gates: early, early: true })} . It returns at once and runs them in the background (an older head's are stopped); the merge agent reuses the result for the same head. Never wait for them, poll them or read their result, and if the call fails, go on.` : ''}
1. Round 1 (the first ready): ${reviewer ? `load ${skillRef(c, reviewer, true)} and follow it end to end: ` : ''}check the acceptance of every issue the PR closes or is part of and every lane task, run CHECKS in the review worktree, review correctness, tests and the project's rules; ${LOCAL ? 'the review lives only in the round file (a local run has no PR)' : 'post one GitHub review with inline comments'}; decide the verdict. Action required = every blocker and must-fix, and every other item you did not mark "(optional)".${T.review ? '\n' + fill(c, T.review, L) : ''}
2. Every round N: write ${D}/reviews/r<N>.md (verdict, the reviewed head, the numbered action list '[severity] path:line — what to do' or "none", and for N > 1 the status of each earlier item). The round number is recorded by the command that follows, never by a call of its own.
   - Action required and N < ${roundLimit}: in one call ${lw.send(c, { lane: L.slug, box: 'impl', kind: 'review', data: `'{"round":<N>,"file":"${D}/reviews/r<N>.md"}'`, set: ['round=<N>', 'stage=fix'] })} , then wait.
   - Action required and ${ROUND_LIMIT(roundLimit)} {"reason":"unresolved"} --set round=<N> --set status=unresolved --set stage=fix and return status unresolved (a retry resumes at stage fix with this round's file).
   - Clean: go to step 4.
3. On ready (round N+1), by reason:
   - review-fix${REVIEW_CI_FIXES ? ', ci-fix' : ''}, or conflict with "semantic": true: a DELTA re-review. Diff your last reviewed head to the new head in the review worktree; verify each earlier item is fixed; run CHECKS for what the delta touches; review the delta in full and other code only where the delta reaches. Read the author's ${LOCAL ? 'answers in the lane worklog' : 'thread replies'}; do not re-raise a finding rebutted with concrete evidence unless you can show the rebuttal wrong with better evidence, and do not add nits you could have raised earlier unless they are real defects. ${gh('Post the re-review on GitHub, then ')}step 2.
   - ${REVIEW_CI_FIXES ? '' : 'ci-fix, or '}conflict with "semantic": false: a RESOLUTION re-review, because every change that reaches ${BASE} is reviewed, conflict resolutions included. \`git -C ${RW} show --remerge-diff <the merge commit>\` shows only what was resolved by hand: check that it keeps both sides' intent; run CHECKS for what it touched. ${gh('Post it on GitHub as a short review, then ')}step 2. If the resolution changed the PR's logic after all, treat it as a delta re-review.
4. Merge: ${lw.state(c, { lane: L.slug, set: ['round=<N>', 'stage=merge'] })} (one call; N is this round), then ask for the merge with head = the head of the latest ready you accepted (the head you reviewed, or for a ready you took to merge without review, the head it names), and act on the answer:
${owner ? `   - ready (every gate but the owner's passed on that head): ${LOCAL
    ? `write ${D}/owner-request.md`
    : `post one PR comment addressed to the owner by role (never an @-mention)`} asking for explicit approval of that full head sha, with the gate results from the answer's notes, and saying that the owner approves by telling the session that runs the lanes "approve ${L.slug} <sha>"; then ${lw.state(c, { lane: L.slug, set: ['stage=owner'] })} , send final {"reason":"awaiting_owner"} --set status=awaiting_owner and return status awaiting_owner. The PR and the worktree stay; the merge happens later, on the owner's approval, without you.
${LOCAL ? '' : `   ${MERGED_OUTSIDE}; the merge agent recorded it): send final {"reason":"merged","merge_sha":"<sha>"} --set status=merged; return status merged.
`}` : `   - merged: send final {"reason":"merged","merge_sha":"<sha>"} --set status=merged; return status merged.
   - ready (this run leaves PRs open): send final {"reason":"ready"} --set status=ready; return status ready.
`}
   - ci_failed (CI or a local check): send ci {"file":"<file>","head":"<head>"} --set stage=ci-fix; wait (step 3).
   - conflict: send conflict {"notes":"<notes>"} --set stage=conflict; wait (step 3).
   - threads_open: the PR has unresolved review threads (the notes list them; bots' included). Triage each as the next round (step 2): a real finding is an action item; your own non-blocking note or an answered rebuttal you accept is resolved with a short reply. No action item left: ask for the merge again.${LOCAL ? '' : `
     Notes starting "${CLOSING_GATE}:" are no thread: the one action item is to edit the PR description as they say (no code change, so the ready may name the same head). When that ready names the head you already reviewed, review nothing: go to step 4.`}
   - head_moved: the branch changed without a ready (an unexpected push). Fetch it and do a delta re-review of the new head as the next round (step 3 rules, then step 2).
   - awaiting_owner: send final {"reason":"awaiting_owner"} --set status=awaiting_owner; return status awaiting_owner.
   - merge_blocked${LOCAL ? '' : MODE === 'pr-only' || owner ? ' (a PR closed without merging)' : ' (a refused merge, or a PR closed without merging: the notes say which)'}: send final {"reason":"merge_blocked"} --set status=merge_blocked --set 'notes=<notes of the answer, without quotes, backticks or $>'; return status merge_blocked.
   - retry: ask again; after 6 merge requests in total, send final {"reason":"failed"} --set status=failed and return status failed.
- If recv times out for ${MAX_IDLE_MIN} consecutive minutes (since the last message you received): send final {"reason":"stalled"} --set status=stalled; return status stalled.
- recv or answer-wait printing "stop": true: return status stopped (no final message).
${REVIEW_OVERRIDES(c, L)}
${HELPERS(c, L.slug, 'review')}
${ENV(c, L, 'review')}
${resume ? '\n' + RESUME + resume : ''}
Return: status, pr_number, rounds, merge_sha, summary.`
}

export function reviewerResume(c: RunConfig, L: any, why: any) {
  const { GH_REPO, LOCAL, RUNDIR } = c
  const D = LANE_DIR(c, L.slug)
  return `${why} You have no memory of earlier rounds: rebuild it once. First run ${lw.state(c, { lane: L.slug })} ; the state it prints (stage, pr, round) ${AUTHORITATIVE}. Read every review in ${D}/reviews/${LOCAL ? ' and the lane worklog (a local run has no PR)' : ` and the PR (gh api repos/${GH_REPO}/pulls/<pr>, gh api repos/${GH_REPO}/pulls/<pr>/reviews, and its review threads)`}. Your next round number is the highest r<N>.md number + 1, and the last reviewed head is the one in the newest review file. Then by stage:
- review (or impl with a ${LOCAL ? 'commit sent for review' : 'PR open'}): a ready message may already be consumed. If the ${LOCAL ? 'branch' : 'PR'} head differs from your last reviewed head (or there is no review yet), review it now (round 1 in full if there is none, otherwise a delta re-review); else wait.
- fix, ci-fix or conflict: wait for the implementation agent's ready.
- merge: ${LOCAL ? 'check the lane state first. status merged: send final {"reason":"merged","merge_sha":"<sha>"} --set status=merged and return status merged.' : `check the PR first (gh api repos/${GH_REPO}/pulls/<pr> --jq '{state,merged,merge_commit_sha}'). "merged": true: send final {"reason":"merged","merge_sha":"<merge_commit_sha>"} --set status=merged --set merge_sha=<merge_commit_sha> and return status merged (this needs no merge agent, so it works while the merger is down). "state": "closed" with "merged": false and no merge request pending (below): send final {"reason":"merge_blocked"} --set status=merge_blocked --set 'notes=PR closed without merging' and return status merge_blocked.`} Otherwise look for an earlier merge request of this lane still pending (ls -t ${RUNDIR}/requests/new/ ${RUNDIR}/requests/taken/ | rg '^${L.slug}-(review|owner)-' , newest first, with no matching ${RUNDIR}/answers/<id>.md: queued or being served; an owner request is the owner's approved merge): if one exists, keep waiting on it with answer-wait; else ask for the merge again.`
}
