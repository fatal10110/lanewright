// ---------------------------------------------------------------------------
// Shared prompt blocks
// ---------------------------------------------------------------------------
import { ALL_LANES, BASE, BASE_REF, DECISIONS, GH_REPO, HELPERS_DEF, HELPER_NAMES, LOCAL, MB, P, PLAN, ROOT, RUN, T, WT, commitTrailer, fill } from '../context.ts'

export const TESTRULE = (L: any) => `CHECKS (HIGHEST PRIORITY; they override every skill and doc on what to run and when):
${fill(T.checks, L) || (LOCAL
    ? `- Run only the checks your change can affect while iterating, and the project's local gate before every commit you send for review. The run's gates check every head before it lands.
- Report the checks you ran and their results in the lane worklog.`
    : `- Run only the checks your change can affect while iterating, and the project's local gate before every push. PR CI runs the full suite on every push.
- Report in the PR body the checks you ran and their results.`)}
`
export const HELPERS = (slug: any, role: any) => HELPER_NAMES.length ? `
Cheap helper agents: you cannot spawn subagents, so a broker workflow runs them for you on cheaper models. One Bash call (timeout 600000):
  ${MB} ask --run ${RUN} --from ${slug}/${role} --type <type> --worktree <your worktree or ''> --question - <<'EOF_ASK'
  <self-contained question: what you need, the leads you already have (paths, symbols), the answer shape you want>
  EOF_ASK
Types:
${HELPER_NAMES.map((n: any) => `- ${n}: ${fill(HELPERS_DEF[n].describe)}${HELPERS_DEF[n].perLane ? ` At most ${HELPERS_DEF[n].perLane} per lane: put everything in one question.` : ''}`).join('\n')}
The call prints {"answer": ...}, or {"pending": true, "id": ...} (keep waiting with \`${MB} answer-wait --run ${RUN} --id <id> --wait 570\`, or work on and check later with --wait 0), or {"error": ...} (broker down: do it inline), or {"stop": true} (the run is stopping: wrap up as your stop rule says). Add --nowait to fire a request and keep working. Answer inline when a search or a targeted read settles it in a few calls. Verify a helper's evidence paths before relying on them.
` : ''

export const ENV = (L: any) => `
Environment rules (all agents):
- Repository: ${ROOT} is the primary checkout of GitHub ${GH_REPO} (base branch ${BASE}). Never write in the primary checkout; edits happen only in lane worktrees under ${WT}/, based on ${BASE_REF}. Your inherited cwd may be an unrelated worktree: ignore it and use absolute paths.
- Working directory: start every shell call with \`cd <worktree> &&\` (the worktree ROOT, never a subdirectory) and write every path root-relative, or use \`git -C <worktree>\`. Tools are always called by the absolute paths in this prompt.
- Never guess a path. When you do not know a file's location, find it in the same call (\`rg --files <dir> -g '<Name>*'\`). "No such file" means look it up, not try a variant.
${fill(T.env, L)}
- GitHub: the gh CLI with REST calls (\`gh api repos/${GH_REPO}/...\`), Bash timeout 300000, up to two retries on HTTP 401 or a network error. gh porcelain (gh pr view/list/ready/checks, gh issue view/list) goes through GraphQL, which some environments refuse with HTTP 403 "GraphQL is not available": use the REST calls named here. Issues: \`gh api repos/${GH_REPO}/issues/<n> --jq '{number,title,state,body,labels:[.labels[].name]}' and gh api repos/${GH_REPO}/issues/<n>/comments --jq '.[]|{user:.user.login,created_at,body}'\`. A PR: \`gh api repos/${GH_REPO}/pulls/<n> --jq '{number,state,draft,head:.head.sha,body}'\`. Review threads (list, resolve): \`gh api graphql\` where it is allowed; where GraphQL is refused, gh api repos/${GH_REPO}/pulls/<n>/ccr/review_threads and gh api -X POST repos/${GH_REPO}/pulls/<n>/ccr/comments/<comment id>/resolve. Read each issue once per agent and keep what you need in your notes or worklog.
- Cost model: every tool call re-sends your WHOLE context (often 100k+ tokens), so the number of calls matters far more than their size. Put every lookup you need right now into ONE call, and never spend a call on something another call can carry.
- Output caps (every output stays in your context and is re-read on every later turn): searches always bounded by path and glob, with \`-m 5\` and \`| head -60\`; git diff of named files or \`--stat\` first; test output through \`| tail -40\`; a known range with the Read tool (offset + limit), at most 80 lines; never print a generated file, a golden or a whole test file.
- Batching: before you look anything up, list every lookup the next step needs and fetch them all in ONE call. Two single-lookup calls in a row is a mistake; so is a lookup the lane brief already answers.
- Editing: the Edit tool needs a Read of that file first (a cat/sed view does not count): Read the range, then Edit. For several mechanical edits at once a heredoc script in one call is fine.
- Waiting: never use sleep loops; wait only through the ${MB} commands named in your instructions, each in one Bash call with timeout 600000.
${LOCAL ? '- This run is local: write nothing to GitHub (no comments, issues or closes). List follow-ups in your result and the worklog instead.' : `- Follow-up issues: dedupe with \`gh api -X GET search/issues -f q='repo:${GH_REPO} is:issue <terms>' --jq '.items[]|{number,title,state}'\` and amend a matching issue instead of duplicating.`}
- Where an issue offers several options, choose the one the project's rules or references settle, else the conservative one, and record it in ${DECISIONS}.
${LOCAL ? '' : `- PRs: one "Closes #n" line per fully resolved issue, "Part of #n" for a partial one.${T.pr ? ' ' + fill(T.pr, L) : ''}\n`}${commitTrailer('', L) ? `- Commit messages end with a blank line then the trailer your lane instructions name.\n` : ''}${P.prFooter ? `- PR bodies end with: ${fill(P.prFooter, L)}\n` : ''}- Put new tests in new or small test files to avoid conflicts between lanes.
${PLAN.exclusions ? '- Never touch (other sessions / owner decisions): ' + fill(PLAN.exclusions, L) + '\n' : ''}${PLAN.env ? fill(PLAN.env, L) + '\n' : ''}- Other lanes run concurrently or later; stay within your lane and do not implement what other lanes own: ${ALL_LANES.map((l: any) => l.slug + '=' + (l.issues || []).concat(l.tasks && l.tasks.length ? ['tasks'] : []).join('/')).join('; ')}.
`
export const STOP_TOOLS = (L: any) => (T.stopTools ? ` ${fill(T.stopTools, L)}` : '')
// The skills are written for a person at the terminal; in a lane run nobody answers questions.
// A function: its text reads the run context, which initContext sets after the modules load.
export const NO_USER = () => `- No user is watching: never stop to ask or to show something first. Where a skill says to ask, decide by the project's rules and references, record the decision in ${DECISIONS}, and go on; where the decision is genuinely the owner's, ${LOCAL ? 'send blocked with the question in its reason' : 'comment the question on the issue and send blocked'}.
- Branches and worktrees come from the worktree command below, never from git checkout or a skill's own branch step.`
export const IMPL_OVERRIDES = (L: any) => `LANE OVERRIDES for the skills (they win over the skill text):
${NO_USER()}${T.implOverrides ? '\n' + fill(T.implOverrides, L) : ''}`
export const REVIEW_OVERRIDES = (L: any) => `LANE OVERRIDES for the review skill (they win over the skill text):
- Review in the review worktree below, not with gh pr checkout; verify as CHECKS says.
- Do not show the user anything first: ${LOCAL ? 'write the round file below; nothing goes to GitHub' : 'post the review directly (event COMMENT, verdict on the first line of the body), then write the round file below'}.
- A lane with several issues or tasks was approved in the plan: one PR for them is not a finding; check every issue's and task's acceptance.${T.reviewOverrides ? '\n' + fill(T.reviewOverrides, L) : ''}`
