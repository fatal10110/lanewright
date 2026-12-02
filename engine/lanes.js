export const meta = {
  name: 'lanewright',
  description: 'lanewright lane runner: per lane (one PR) a long-lived implementation agent and a long-lived review agent loop through a file mailbox until the PR is clean and merged; merger and helper roles run the cheap merge and helper agents',
  whenToUse: 'Run by the lanewright run skill: one Workflow per track (role track), one merger and one helper broker over the same plan and profile',
  phases: [
    { title: 'Implement', detail: 'lane brief, then a long-lived implementation agent per PR; fixes every review, CI and conflict round' },
    { title: 'Review', detail: 'long-lived review agent per PR; delta re-reviews; requests the merge' },
    { title: 'Merge', detail: 'merger: head check, branch update, CI wait, squash merge' },
    { title: 'Coordinate', detail: 'first-push watch, final delivery, wave barrier, status' },
    { title: 'Helpers', detail: 'helper broker: the helper agents the profile defines' },
  ],
}

// ---------------------------------------------------------------------------
// Arguments: {run, epoch, role: 'track'|'merger'|'helper', track, plan, profile, ...}
// `profile` is the resolved project profile that `lw profile` prints. Every project-specific word
// of every prompt comes from it; this file holds only the protocol.
// ---------------------------------------------------------------------------
const A = args || {}
const P = A.profile || {}
const T = P.text || {}
const ROOT = P.root
const GH_REPO = P.repo
const WT = P.worktrees
const STATE = P.state
const TOOL = P.cli
const RUN = A.run
const ROLE = A.role === 'broker' ? 'helper' : (A.role || (Array.isArray((A.plan || {}).lanes) ? 'worker' : 'track'))
const PLAN = A.plan || {}
// A plan's base (an integration branch) wins over the profile's for its run.
const BASE = PLAN.base || P.base || 'main'
// A plan is waves and tracks, or a dependency graph (`lanes` with deps) that worker workflows
// claim lanes from (lw claim). Workers stand in for tracks in the brokers' end condition.
const GRAPH = Array.isArray(PLAN.lanes)
const TRACKS = GRAPH ? (A.workers || ['w1']) : (PLAN.tracks || [])
const TRACK = GRAPH ? A.worker : A.track
const RUNDIR = STATE + '/' + RUN
// Models per role. Nothing is hard-coded here: a role the profile (or args.models) does not name runs
// on its agent type's own model (agents/lw-<role>.md). impl/review: a lane's implModel/reviewModel
// overrides them for that lane.
const M = Object.assign({ merge: null, coord: null, deliver: null, scout: null, runner: null, brief: null, impl: null, review: null }, P.models || {}, A.models || {})
// Slim agent types: each role runs as a type that lists only the tools it uses (and, for the
// mechanical roles, a cheap model and a turn cap), so no agent pays for the session's MCP tools,
// skill listing or deferred-tool list. The plugin ships them as lw-<role>; installed as a plugin they
// are namespaced, copied into a project (lw agents --install) they are not. A candidate missing from
// the session's registry is dropped once. A role with no candidate left stops the workflow: it never
// falls back to the default subagent, which carries every tool, unless the profile opts in for that
// role with agentTypes.<role> = [].
const ROLES = ['coord', 'deliver', 'merge', 'impl', 'review', 'runner', 'scout', 'brief']
const AT = Object.fromEntries(ROLES.map(r => [r, ['lanewright:lw-' + r, 'lw-' + r]]))
const DEFAULT_OK = new Set()
for (const [r, t] of Object.entries(Object.assign({}, P.agentTypes || {}, A.agentTypes || {}))) {
  AT[r] = t ? [].concat(t) : []
  if (!AT[r].length) DEFAULT_OK.add(r)
}
const TRIED = Object.fromEntries(Object.entries(AT).map(([r, t]) => [r, t.slice()]))
const MISSING = 'lanewright: missing agent type. '
const MISSING_TYPES = role => `no agent type for the ${role} role is installed in this session (tried ${TRIED[role].join(', ')}). ${TRIED[role].some(t => /lw-/.test(t)) ? 'Install the lanewright plugin, or copy its agents into the project with lw agents --install' : 'Install that project agent'}, start a new session, run lw resume and relaunch. To run ${role} agents on the default subagent with every tool anyway, set agentTypes.${role} to [] in the profile.`
// A null model or effort means "not set": the agent type's own default applies.
const clean = opts => Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== null && v !== undefined))
async function agentAs(role, prompt, opts) {
  while ((AT[role] || []).length) {
    const type = AT[role][0]
    try {
      return await agent(prompt, clean(Object.assign({}, opts, { agentType: type })))
    } catch (e) {
      if (!/agent type .* not found/i.test(String(e))) throw e
      log(`agent type ${type} is not in this session's registry; ${role} agents try the next candidate`)
      AT[role] = AT[role].filter(t => t !== type)
    }
  }
  if (!DEFAULT_OK.has(role)) throw new Error(MISSING + MISSING_TYPES(role))
  return agent(prompt, clean(opts))
}
const SLOTS = A.slots || 2
const LANES = A.lanesPerTrack || Math.max(1, Math.floor(SLOTS / 2))
const MAX_ROUNDS = A.maxRounds || 8
const REVIEW_CI_FIXES = A.reviewCiFixes !== false
// lw-coord's turn cap (40) bounds one agent's polls: a few turns go to the output and a first drain.
const WAIT_CALLS = Math.min(A.waitCalls || 6, 30)
const TAKE_CALLS = Math.min(A.takeCalls || 6, 30)
const MAX_IDLE_MIN = A.maxIdleMin || 240
// Before the first push the implementation agent is working, not idle: it gets its own budget.
const MAX_IMPL_MIN = A.maxImplMin || 720
const RESTARTS = A.restarts === undefined ? 2 : A.restarts
// A lane brief (a cheap scout gathers the lane's issues, references, code anchors and commands)
// before the implementation agent starts, so the expensive agent does not explore with dozens of lookups.
const BRIEF = A.brief !== false
// An implementation agent returns "checkpoint" to hand over to a fresh agent with an empty context;
// checkpoints are not failures and do not use the restart budget.
const MAX_CHECKPOINTS = A.maxCheckpoints === undefined ? 6 : A.maxCheckpoints
const EPOCH = String(A.epoch || '1')
const RETRY = A.retry || []
const HELPERS_DEF = P.helpers || {}
// How a clean lane lands: squash (merge the PR), pr-only (leave it open, reviewed and gated: status
// ready), local (no remote: squash the lane branch into the local base with lw local-merge).
const MODE = PLAN.integrate || P.integrate || 'squash'
const LOCAL = MODE === 'local'
const SATISFIED = ['merged', 'no_change']
// awaiting_owner: clean, waiting for the owner's approval (PR open); ready: clean and gated, PR open (pr-only).
const DONE_BEFORE = ['merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'skipped', 'awaiting_owner', 'ready']
// Set once any lane of this track has seen STOP: lanes not started yet then return without starting.
let STOPPING = false
const FINAL = ['merged', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'no_change', 'blocked', 'awaiting_owner', 'ready']

if (!RUN) throw new Error('args.run is required')
if (!ROOT || !String(ROOT).startsWith('/') || !WT || !STATE || !TOOL) throw new Error('args.profile must be the resolved profile that `lw profile` prints (root, worktrees, state and cli are missing)')
if (/\.py$/.test(String(TOOL))) throw new Error(`profile.cli ${TOOL} is the Python CLI, which this engine no longer runs: rerun \`lw profile --write\` with the updated plugin (node <plugin>/cli/lw.mjs profile --write) and pass the profile it prints`)
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(GH_REPO || '')) throw new Error('profile.repo must be owner/name')
if (!['squash', 'pr-only', 'local'].includes(MODE)) throw new Error('integrate must be squash, pr-only or local')
if (!['track', 'worker', 'merger', 'helper'].includes(ROLE)) throw new Error('args.role must be track, worker, merger or helper')
if (ROLE === 'track' && GRAPH) throw new Error('this plan is a dependency graph (lanes): launch workers (role worker), not tracks')
if (ROLE === 'worker' && !GRAPH) throw new Error('role worker needs a dependency-graph plan (lanes); this plan has waves: launch tracks')
if (ROLE === 'track' && !TRACKS.includes(TRACK)) throw new Error(`args.track ${TRACK} is not in plan.tracks ${TRACKS.join(',')}`)
if (GRAPH && ['merger', 'helper'].includes(ROLE) && !Array.isArray(A.workers)) throw new Error('a dependency-graph run needs args.workers (every worker\'s name) for the merger and the helper too: they end when every worker has finished')
if (ROLE === 'worker' && !TRACKS.includes(TRACK)) throw new Error(`args.worker ${TRACK} is not in args.workers ${TRACKS.join(',')}`)
for (const L of GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap(w => w.lanes || [])) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(L.slug || '')) throw new Error(`bad lane slug ${JSON.stringify(L.slug)}: run lw validate on the plan`)
}
if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(RUN) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(EPOCH)) throw new Error('args.run and args.epoch must be simple names')
if (LANES * 2 > SLOTS) log(`warning: ${LANES} lanes need ${LANES * 2} agent slots but slots=${SLOTS}; lanes will stall on the concurrency cap`)

const MB = `node ${TOOL} --state ${STATE}`
const LANE_DIR = slug => `${RUNDIR}/lanes/${slug}`
const ALL_LANES = GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap(w => w.lanes || [])
const LANE_BY = Object.fromEntries(ALL_LANES.map(l => [l.slug, l]))
const BRANCH = L => L.branch || (P.branch || 'wf/{slug}').split('{slug}').join(L.slug)
const LWT = L => `${WT}/wf-${L.slug}`
// What lanes branch from and compare against: the remote base, or in local mode the local branch.
const BASE_REF = LOCAL ? BASE : `origin/${BASE}`
const sq = obj => JSON.stringify(obj).replace(/'/g, '\\u0027')

// ---------------------------------------------------------------------------
// Profile text: {{name}} placeholders are filled from the run (and, in lane prompts, the lane).
// ---------------------------------------------------------------------------
const CTX = { ...(P.paths || {}), root: ROOT, repo: GH_REPO, base: BASE, worktrees: WT, state: STATE, run: RUN, rundir: RUNDIR, lw: MB, tools: P.toolsDir || '' }
const laneCtx = L => L ? { slug: L.slug, branch: BRANCH(L), worktree: LWT(L), review_worktree: `${WT}/review-${L.slug}`, lane_dir: LANE_DIR(L.slug) } : {}
function fill(text, L) {
  if (!text) return ''
  const ctx = Object.assign({}, CTX, laneCtx(L))
  return String(text).replace(/\{\{(\w+)\}\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m))
}
const block = (title, text, L) => (text ? `\n${title}\n${fill(text, L)}\n` : '')
// `when` matches a lane when every listed lane field (milestone, slug, labels, any field) matches its regex.
const matches = (when, L) => Object.entries(when || {}).every(([k, re]) => {
  const v = L[k]
  return v !== undefined && [].concat(v).some(x => new RegExp(re).test(String(x)))
})
// Lane-specific text: entries whose `when` matches the lane.
function laneText(L) {
  return (T.lanes || []).filter(e => matches(e.when, L)).map(e => fill(e.text, L)).join('\n')
}
// Gates: what must pass on a head before the lane lands. A gate applies to a lane when it has no
// `when`, its `when` matches, or the lane lists it in its own `gates`.
const GATES = (P.gates || (LOCAL ? [] : [{ name: 'ci', kind: 'ci' }])).map(g => (typeof g === 'string' ? { name: g, kind: g } : Object.assign({ name: g.kind }, g)))
const laneGates = L => GATES.filter(g => !g.when || matches(g.when, L) || (L.gates || []).includes(g.name)).map(g => g.name)
const needsOwner = L => laneGates(L).some(n => GATES.find(g => g.name === n).kind === 'owner-approval')
const SKILL_DIR = (P.skills || {}).dir || ''
const skill = key => (P.skills || {})[key]
const skillRef = (name, overrides) => `the project skill \`${name}\` (Read ${SKILL_DIR}/${name}/SKILL.md with the Read tool and follow it${overrides ? ', with the LANE OVERRIDES below' : ''}; paths it names resolve from ${SKILL_DIR}/${name}/)`
const commitTrailer = (model, L) => fill(((P.commitTrailers || {})[model || ''] || P.commitTrailer || ''), L)
const issuesText = L => [].concat((L.issues || []).map(i => '#' + i), (L.tasks || []).length ? [`${L.tasks.length} task(s)`] : []).join(', ')
const tasksBlock = L => (L.tasks || []).length ? `\nTASKS (this lane's work items; each is part of the PR):\n${L.tasks.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n` : ''

// ---------------------------------------------------------------------------
// Shared prompt blocks
// ---------------------------------------------------------------------------
const TESTRULE = L => `CHECKS (HIGHEST PRIORITY; they override every skill and doc on what to run and when):
${fill(T.checks, L) || (LOCAL
    ? `- Run only the checks your change can affect while iterating, and the project's local gate before every commit you send for review. The run's gates check every head before it lands.
- Report the checks you ran and their results in the lane worklog.`
    : `- Run only the checks your change can affect while iterating, and the project's local gate before every push. PR CI runs the full suite on every push.
- Report in the PR body the checks you ran and their results.`)}
`
const HELPER_NAMES = Object.keys(HELPERS_DEF)
const HELPERS = (slug, role) => HELPER_NAMES.length ? `
Cheap helper agents: you cannot spawn subagents, so a broker workflow runs them for you on cheaper models. One Bash call (timeout 600000):
  ${MB} ask --run ${RUN} --from ${slug}/${role} --type <type> --worktree <your worktree or ''> --question - <<'EOF_ASK'
  <self-contained question: what you need, the leads you already have (paths, symbols), the answer shape you want>
  EOF_ASK
Types:
${HELPER_NAMES.map(n => `- ${n}: ${fill(HELPERS_DEF[n].describe)}${HELPERS_DEF[n].perLane ? ` At most ${HELPERS_DEF[n].perLane} per lane: put everything in one question.` : ''}`).join('\n')}
The call prints {"answer": ...}, or {"pending": true, "id": ...} (keep waiting with \`${MB} answer-wait --run ${RUN} --id <id> --wait 570\`, or work on and check later with --wait 0), or {"error": ...} (broker down: do it inline), or {"stop": true} (the run is stopping: wrap up as your stop rule says). Add --nowait to fire a request and keep working. Answer inline when a search or a targeted read settles it in a few calls. Verify a helper's evidence paths before relying on them.
` : ''
// Where agents record decisions: the PR body, or the worklog in a local run (no PR, no GitHub writes).
const DECISIONS = LOCAL ? 'a "Decisions" section of the lane worklog' : 'a "Decisions" section of the PR body'
const ENV = L => `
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
${PLAN.exclusions ? '- Never touch (other sessions / owner decisions): ' + fill(PLAN.exclusions, L) + '\n' : ''}${PLAN.env ? fill(PLAN.env, L) + '\n' : ''}- Other lanes run concurrently or later; stay within your lane and do not implement what other lanes own: ${ALL_LANES.map(l => l.slug + '=' + (l.issues || []).concat(l.tasks && l.tasks.length ? ['tasks'] : []).join('/')).join('; ')}.
`
// The merge answers a reviewer can get, by how the run lands lanes.
const ANSWERS = L => (needsOwner(L) ? ['ready'] : LOCAL ? ['merged'] : MODE === 'pr-only' ? ['ready'] : ['merged'])
  .concat(['conflict', 'ci_failed'], LOCAL ? [] : ['threads_open'], ['awaiting_owner', 'head_moved', 'merge_blocked', 'retry']).join('|')
const STOP_TOOLS = L => (T.stopTools ? ` ${fill(T.stopTools, L)}` : '')
// The skills are written for a person at the terminal; in a lane run nobody answers questions.
const NO_USER = `- No user is watching: never stop to ask or to show something first. Where a skill says to ask, decide by the project's rules and references, record the decision in ${DECISIONS}, and go on; where the decision is genuinely the owner's, ${LOCAL ? 'send blocked with the question in its reason' : 'comment the question on the issue and send blocked'}.
- Branches and worktrees come from the worktree command below, never from git checkout or a skill's own branch step.`
const IMPL_OVERRIDES = L => `LANE OVERRIDES for the skills (they win over the skill text):
${NO_USER}${T.implOverrides ? '\n' + fill(T.implOverrides, L) : ''}`
const REVIEW_OVERRIDES = L => `LANE OVERRIDES for the review skill (they win over the skill text):
- Review in the review worktree below, not with gh pr checkout; verify as CHECKS says.
- Do not show the user anything first: ${LOCAL ? 'write the round file below; nothing goes to GitHub' : 'post the review directly (event COMMENT, verdict on the first line of the body), then write the round file below'}.
- A lane with several issues or tasks was approved in the plan: one PR for them is not a finding; check every issue's and task's acceptance.${T.reviewOverrides ? '\n' + fill(T.reviewOverrides, L) : ''}`

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const IMPL_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'idle_exit', 'checkpoint', 'awaiting_owner', 'ready'] },
    pr_number: { type: 'integer' },
    closes: { type: 'array', items: { type: 'integer' } },
    summary: { type: 'string' },
    followups_filed: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'summary'],
}
const REVIEWER_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['merged', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'idle_exit', 'no_change', 'blocked', 'awaiting_owner', 'ready'] },
    pr_number: { type: 'integer' },
    rounds: { type: 'integer' },
    merge_sha: { type: 'string' },
    summary: { type: 'string', description: 'one line per round: verdict and item count; merge attempts and outcomes' },
  },
  required: ['status', 'summary'],
}
const WAIT_SCHEMA = {
  type: 'object',
  properties: {
    messages: { type: 'array', items: { type: 'object', properties: { seq: { type: 'integer' }, kind: { type: 'string' }, data: { type: 'string', description: 'the message data object, as a JSON string' } }, required: ['seq', 'kind', 'data'] } },
    timeout: { type: 'boolean' },
    stop: { type: 'boolean' },
  },
  required: ['messages', 'timeout'],
}
const MERGE_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['merged', 'ready', 'conflict', 'ci_failed', 'threads_open', 'awaiting_owner', 'head_moved', 'merge_blocked', 'retry'] },
    answered: { type: 'boolean', description: 'true once the answer file was written' },
    merge_sha: { type: 'string' },
    notes: { type: 'string' },
  },
  required: ['status', 'answered', 'notes'],
}
const LINES_SCHEMA = {
  type: 'object',
  properties: { passed: { type: 'boolean' }, stop: { type: 'boolean' }, lines: { type: 'array', items: { type: 'string' } } },
  required: ['lines'],
}
const CLAIM_SCHEMA = {
  type: 'object',
  properties: {
    lane: { type: 'string' }, prev_line: { type: 'string' }, retried: { type: 'boolean' },
    done: { type: 'boolean' }, wait: { type: 'boolean' }, stop: { type: 'boolean' }, drain: { type: 'boolean' }, recorded: { type: 'boolean' },
    skipped: { type: 'array', items: { type: 'string' } }, waiting_owner: { type: 'array', items: { type: 'string' } },
  },
}
const WRITTEN_SCHEMA = { type: 'object', properties: { written: { type: 'boolean' } }, required: ['written'] }
const TAKE_SCHEMA = {
  type: 'object',
  properties: {
    events: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, from: { type: 'string' } }, required: ['id', 'type', 'from'] } },
    timeout: { type: 'boolean' },
    stop: { type: 'boolean' },
  },
  required: ['events', 'stop'],
}

// ---------------------------------------------------------------------------
// Prompts: the two long-lived agents of a lane
// ---------------------------------------------------------------------------
function implPrompt(L, resume, brief, canCheckpoint) {
  const D = LANE_DIR(L.slug)
  const checkpointRules = canCheckpoint
    ? `CHECKPOINTS (your cost is turns x context, so hand over instead of growing):
- Right after you send the first ready (reason initial): bring ${D}/worklog.md fully up to date (state, PR number, decisions and why, files changed, the exact test commands, open questions) and return status checkpoint. A fresh agent handles the review, CI and conflict rounds from the worklog.
- Any other time your conversation has grown long (about 60 tool calls since you started, or a context warning) and you are at a clean point (edits saved, worklog listing the exact remaining steps), or you are about to wait on recv after a long round: update the worklog and return status checkpoint. Never checkpoint in the middle of an edit, with uncommitted work the worklog does not describe, or with a message read but not handled.`
    : `CHECKPOINTS: none are left for this lane. Never return status checkpoint; keep working until the final message or another return the protocol names.`
  const impl = skill('implement')
  const fixer = skill('fixComments')
  return `${TESTRULE(L)}
You are the long-lived implementation agent for lane "${L.slug}" (${GRAPH ? `worker ${TRACK}` : `wave ${L.wave}, track ${TRACK}`}) of ${GH_REPO}: ${issuesText(L)}.
${L.note || ''}${tasksBlock(L)}${laneText(L)}
You own this PR's code: you implement it and fix every review round, CI failure and merge conflict, handing over to a fresh implementation agent at the CHECKPOINTS below so no agent carries a huge context. One long-lived review agent reviews every push and routes merge results back through the lane mailbox. You never merge.
${brief ? `\nLANE BRIEF (a scout prepared it from ${BASE_REF}; it is also in ${D}/brief.md). Rely on it instead of repeating its searches; verify only what you change or what looks wrong:\n${brief}\n` : resume ? `\nThe lane brief is in ${D}/brief.md: Read it once if the lane is still at stage impl; review, CI and conflict rounds rarely need it.\n` : ''}

PHASE 1 — implement. ${impl ? `Load and follow ${skillRef(impl, true)}: ` : ''}${brief
    ? 'the LANE BRIEF above already holds the issues, the references and the code anchors, so start from it: read live only what it lacks or marks open (issue comments newer than the brief included), and research only what it does not cover'
    : `read each issue live with its comments, verify each gap still exists on ${BASE_REF}, and research the references the project's rules name`} (through the helpers below where they fit), implement the smallest complete change for this lane with a test per acceptance item, run CHECKS, then ${LOCAL ? 'commit on your branch: this run is local, so there is no push and no PR, and the review agent reads your branch directly.' : `open ONE PR, ready for review (not draft), against ${BASE}.`}${needsOwner(L) ? ` This lane lands only on the owner's explicit approval: say so in a "Needs owner approval" line of the ${LOCAL ? 'worklog' : 'PR body'}.` : ''}${T.implement ? '\n' + fill(T.implement, L) : ''}
- Worktree: ${MB} worktree --run ${RUN} --lane ${L.slug} --branch ${BRANCH(L)} (one call: creates or reuses ${LWT(L)} on branch ${BRANCH(L)} from ${BASE_REF}, runs the project's worktree setup when it creates it, records it in the lane state, and prints head, dirty files and how far it is behind ${BASE}; while it prints setup.pending true, run it again: it waits for the running setup). ${LOCAL ? 'Never push: a local run keeps every branch in this repository.' : `Push with git -C ${LWT(L)} push -u origin ${BRANCH(L)}.`}
${(L.deps || []).length ? `- This lane builds on lane(s) ${L.deps.join(', ')}, already merged to ${BASE_REF}: read what they added (${LOCAL ? `git -C ${LWT(L)} log ${BASE}` : 'their merged PRs'}) and reuse it.` : ''}
- An issue already fixed on ${BASE} or stale: no code for it; ${LOCAL ? 'say so with evidence in the worklog and your result (a local run writes nothing to GitHub)' : `comment with evidence (${BASE} SHA, file:line, merging PR), close it, leave it out of "Closes"`}.
- Keep ${D}/worklog.md current: decisions and why, evidence paths, what each round changed, open questions. A replacement agent resumes from it if you stop.
- STOP: once the run is stopping, every ${MB} call prints "stop": true.${STOP_TOOLS(L)} When you see it: update the worklog (where you are, what is left), push nothing, and return status stopped. Never spend a call of its own checking for it.

MAILBOX (each command in its own Bash call, timeout 600000):
- To the review agent: ${MB} send --run ${RUN} --lane ${L.slug} --box review --kind <kind> --data '<json object>' [--set key=value ...]
  * ready {"reason":"initial|review-fix|ci-fix|conflict","pr":${LOCAL ? '0' : '<n>'},"head":"<${LOCAL ? 'branch head' : 'pushed'} sha>","semantic":<bool>} after every ${LOCAL ? 'commit' : 'push'} that should move on; add --set stage=review${LOCAL ? '' : ' --set pr=<n>'} --set head=<sha>.
  * no_change {"summary":"..."} with --set status=no_change, or blocked {"reason":"..."} with --set status=blocked (${LOCAL ? 'the blocker in its reason' : 'after commenting the blocker on the issue'}): only before a PR exists; then return at once.
- Wait for the review agent: ${MB} recv --run ${RUN} --lane ${L.slug} --box impl --wait 570 ; run it again while it prints "timeout": true.${LOCAL ? '' : ` Before working on a review, ci or conflict message, run git -C ${LWT(L)} pull --no-rebase origin ${BRANCH(L)} : the merge agent may have pushed a branch-update merge commit, and your push must stay a fast-forward (not for final: a merged branch is already deleted).`} Messages:
  * review {"round":N,"file":"..."}: ${LOCAL
    ? `read the file, verify each item against the code and the project's references, fix every confirmed in-scope finding with tests, answer every item in ${D}/worklog.md with evidence (fixed in <sha>, or a rebuttal citing the rule, decision or reference file:line), run CHECKS, commit, send ready reason review-fix.`
    : `read the file (and the PR's unresolved threads), then ${fixer ? `follow ${skillRef(fixer, true)}: ` : ''}verify each item against the code and the project's references, fix every confirmed in-scope finding with tests, reply on every thread with evidence (fixed-in SHA, or a rebuttal citing the rule, decision or reference file:line), resolve fixed threads, file follow-ups for valid out-of-scope items, run CHECKS, push (never force-push), send ready reason review-fix.`} You already know the code: re-read only what the findings point at.
  * ci {"file":"...","head":"..."}: a gate (CI or a local check) failed for a real reason; read the file, fix, run CHECKS, ${LOCAL ? 'commit' : 'push'}, send ready reason ci-fix.
  * conflict {"notes":"..."}: the branch cannot be updated automatically. ${LOCAL ? `Merge ${BASE}` : `git fetch origin; merge origin/${BASE}`} into your branch (never rebase, never force-push); resolve; run CHECKS for what the resolution touched; ${LOCAL ? 'commit' : 'push'}; send ready reason conflict with "semantic": true when the resolution changed the PR's logic, else false.${T.conflict ? ' ' + fill(T.conflict, L) : ''}
  * final {"reason":"merged|ready|awaiting_owner|unresolved|stalled|merge_blocked|failed|stopped"}: if merged, run ${MB} worktree --run ${RUN} --lane ${L.slug} --remove (worktree and local branch); otherwise keep both. Update the worklog and return your result with status = the final reason.
  * A message identical to one you already handled (same kind and round/file): ignore it.
  * recv printing "stop": true: the run is stopping; update the worklog and return status stopped.
- If recv times out for ${MAX_IDLE_MIN} consecutive minutes (since the last message you received), update the worklog and return status idle_exit.
${checkpointRules}
- Skills: Read each SKILL.md once per agent and keep what you need in your notes; never re-read or \`cat\` it again.
${IMPL_OVERRIDES(L)}
${HELPERS(L.slug, 'impl')}
${ENV(L)}${commitTrailer(L.implModel || M.impl, L) ? `- Your commit trailer: ${commitTrailer(L.implModel || M.impl, L)}\n` : ''}
${resume ? '\nRESUME: ' + resume : ''}
Return: status, pr_number, closes, summary (what changed, key files, decisions), followups_filed.`
}

function implResume(L, why) {
  const D = LANE_DIR(L.slug)
  return `${why} First run ${MB} state --run ${RUN} --lane ${L.slug} --set status=active ; the state it prints (stage, pr, round) is authoritative. Rebuild your context from ${D}/worklog.md, ${LOCAL ? 'the branch log' : `the PR if there is one (gh api repos/${GH_REPO}/pulls/<n> and its unresolved review threads)`}; for the code, \`git -C ${LWT(L)} diff --stat ${BASE_REF}...HEAD\`, then only the hunks a review item or the worklog points at; never the whole PR diff), ${D}/reviews/ and ${D}/ci/. Reuse worktree ${LWT(L)} (recreate it with the worktree command if missing). Then by stage:
- impl: finish the implementation and continue with the protocol.
- review or merge: the review agent is working; go straight to recv.
- fix: the newest review in ${D}/reviews/ may be partly addressed; compare what is pushed with what was asked, finish it, ${LOCAL ? 'commit' : 'push'}, send ready reason review-fix.
- ci-fix or conflict: the triggering message may already be consumed; read the newest file in ${D}/ci/ or merge ${BASE_REF} as the protocol says, fix, ${LOCAL ? 'commit' : 'push'}, send ready with the matching reason.`
}

function briefPrompt(L) {
  const D = LANE_DIR(L.slug)
  return `You prepare the LANE BRIEF for lane "${L.slug}" of ${GH_REPO} (${issuesText(L)}). An expensive implementation agent starts right after you with your brief in its prompt; every fact you hand it saves it a lookup. Gather facts; do not design the change, do not write code, do not run tests.
Lane note: ${L.note || '(none)'}${tasksBlock(L)}${laneText(L)}
Steps (batch: several lookups per Bash call):
1. ${MB} worktree --run ${RUN} --lane ${L.slug} --branch ${BRANCH(L)}   (creates ${LWT(L)} on ${BASE_REF}; all repo paths below are relative to it).
2. Issues: for each lane issue gh api repos/${GH_REPO}/issues/<n> --jq '{number,title,state,body,labels:[.labels[].name]}' and gh api repos/${GH_REPO}/issues/<n>/comments --jq '.[]|{user:.user.login,created_at,body}'; for every issue its body names as a dependency or blocker, gh api repos/${GH_REPO}/issues/<b> --jq '{state,title}'. Note decisions made in comments. For each task in TASKS, the requirement and how to check it.
${fill(T.brief, L) || `3. Code anchors (worktree-relative, with line numbers): the files and functions to change, the closest existing sibling to copy, the tests to extend or copy, and the docs that must name the change.
4. Blockers: an open dependency, an owner decision the issue says is still needed: list it first, under BLOCKER, with evidence.
5. Commands: the scoped test commands and the local gate (CHECKS).`}
Write the brief as markdown, at most 250 lines: sections BLOCKER (only if any), Issues and tasks (requirements, acceptance, decisions already made in comments), References, Code anchors, Tests and commands, Open questions. Paths with line numbers; short excerpts (at most 15 lines) only where the exact text matters. Save it with one Bash call: cat > ${D}/brief.md <<'EOF_BRIEF' ... EOF_BRIEF (mkdir -p ${D} first). Your final message is the brief itself, verbatim.
STOP: once the run is stopping (or draining), ${MB} calls print "stop": true.${STOP_TOOLS(L)} When you see it, do nothing more and make your final message exactly STOP.
${ENV(L)}`
}

function reviewerPrompt(L, resume, roundLimit) {
  const D = LANE_DIR(L.slug)
  const RW = `${WT}/review-${L.slug}`
  const reviewer = skill('review')
  const owner = needsOwner(L)
  const gh = text => (LOCAL ? '' : text)
  return `${TESTRULE(L)}
You are the long-lived review agent for lane "${L.slug}" (${issuesText(L)}) of ${GH_REPO}. You stay alive for the PR's whole life: you review the first push in full, then wait for the implementation agent's fixes and re-review ONLY what changed, request the merge when the PR is clean, and route CI failures and conflicts back to the implementation agent. You keep your context between rounds: never re-read a file, issue, thread or reference you already read unless the new delta touches it.
${L.note || ''}${tasksBlock(L)}${laneText(L)}
Review worktree: ${RW}, detached. At the start of every round run ${MB} worktree --run ${RUN} --lane ${L.slug} --review in a Bash call of its own (creates and sets it up the first time, then moves it to the current ${LOCAL ? BRANCH(L) : `origin/${BRANCH(L)}`}, and prints the head; while it prints setup.pending true, run it again). Remove it when you return: the same command with --remove.
Cost rules: ${reviewer ? `Read the review skill's SKILL.md ONCE (round 1) with the Read tool and keep its checklist in your notes; never re-read or \`cat\` it again, and never chain it to another command. ` : ''}Review from the diff: \`git -C ${RW} diff --stat <base>..<head>\`, then the hunks of the files you review, then surrounding code in ranges of at most 80 lines. Do not print whole files.

MAILBOX (each command in its own Bash call, timeout 600000):
- Wait for the implementation agent: ${MB} recv --run ${RUN} --lane ${L.slug} --box review --wait 570 ; run it again while it prints "timeout": true. You get ready {"reason","pr","head","semantic"}, or rarely no_change/blocked (then return that status).
- To the implementation agent: ${MB} send --run ${RUN} --lane ${L.slug} --box impl --kind <review|ci|conflict|final> --data '<json object>' [--set key=value ...]
- ${owner ? `This lane lands only on the owner's explicit approval, so your request never merges: the merge agent runs the lane's other gates on the head and answers ready when they pass (step 4 says what follows). ` : ''}Merge requests go to the merge agent (cheap model) through the merger broker:
  ${MB} ask --run ${RUN} --from ${L.slug}/review --type merge --question '{"pr":${LOCAL ? 0 : '<n>'},"head":"<sha>"}' --wait 570
  It takes a while (the gates run): while it prints "pending": true, run ${MB} answer-wait --run ${RUN} --id <id> --wait 570 again, always with the same id (a pending request is still being served; never ask again while one is pending). The answer is a JSON object {"status":"${ANSWERS(L)}","merge_sha","file","head","notes"}. "stop": true: return status stopped. An "error" (the merge broker is not running): ${MB} pause --secs 300, then ask again; after 6 such errors, send final {"reason":"failed"} --set status=failed and return status failed.

LOOP:
1. Round 1 (the first ready): ${reviewer ? `load ${skillRef(reviewer, true)} and follow it end to end: ` : ''}check the acceptance of every issue the PR closes or is part of and every lane task, run CHECKS in the review worktree, review correctness, tests and the project's rules; ${LOCAL ? 'the review lives only in the round file (a local run has no PR)' : 'post one GitHub review with inline comments'}; decide the verdict. Action required = every blocker and must-fix, and every other item you did not mark "(optional)".${T.review ? '\n' + fill(T.review, L) : ''}
2. Every round N: write ${D}/reviews/r<N>.md (verdict, the reviewed head, the numbered action list '[severity] path:line — what to do' or "none", and for N > 1 the status of each earlier item), then ${MB} state --run ${RUN} --lane ${L.slug} --set round=<N> .
   - Action required and N < ${roundLimit}: send review {"round":N,"file":"${D}/reviews/r<N>.md"} --set stage=fix, then wait.
   - Action required and N >= ${roundLimit}: send final {"reason":"unresolved"} --set status=unresolved --set stage=fix and return status unresolved (a retry resumes at stage fix with this round's file).
   - Clean: go to step 4.
3. On ready (round N+1), by reason:
   - review-fix${REVIEW_CI_FIXES ? ', ci-fix' : ''}, or conflict with "semantic": true: a DELTA re-review. Diff your last reviewed head to the new head in the review worktree; verify each earlier item is fixed; run CHECKS for what the delta touches; review the delta in full and other code only where the delta reaches. Read the author's ${LOCAL ? 'answers in the lane worklog' : 'thread replies'}; do not re-raise a finding rebutted with concrete evidence unless you can show the rebuttal wrong with better evidence, and do not add nits you could have raised earlier unless they are real defects. ${gh('Post the re-review on GitHub, then ')}step 2.
   - ${REVIEW_CI_FIXES ? '' : 'ci-fix, or '}conflict with "semantic": false: a RESOLUTION re-review, because every change that reaches ${BASE} is reviewed, conflict resolutions included. \`git -C ${RW} show --remerge-diff <the merge commit>\` shows only what was resolved by hand: check that it keeps both sides' intent; run CHECKS for what it touched. ${gh('Post it on GitHub as a short review, then ')}step 2. If the resolution changed the PR's logic after all, treat it as a delta re-review.
4. Merge: ${MB} state --run ${RUN} --lane ${L.slug} --set stage=merge , then ask for the merge with head = the head of the latest ready you accepted (the head you reviewed, or for a ready you took to merge without review, the head it names), and act on the answer:
${owner ? `   - ready (every gate but the owner's passed on that head): ${LOCAL
    ? `write ${D}/owner-request.md`
    : `post one PR comment addressed to the owner by role (never an @-mention)`} asking for explicit approval of that full head sha, with the gate results from the answer's notes, and saying that the owner approves by telling the session that runs the lanes "approve ${L.slug} <sha>"; then ${MB} state --run ${RUN} --lane ${L.slug} --set stage=owner , send final {"reason":"awaiting_owner"} --set status=awaiting_owner and return status awaiting_owner. The PR and the worktree stay; the merge happens later, on the owner's approval, without you.
` : `   - merged: send final {"reason":"merged","merge_sha":"<sha>"} --set status=merged; return status merged.
   - ready (this run leaves PRs open): send final {"reason":"ready"} --set status=ready; return status ready.
`}
   - ci_failed (CI or a local check): send ci {"file":"<file>","head":"<head>"} --set stage=ci-fix; wait (step 3).
   - conflict: send conflict {"notes":"<notes>"} --set stage=conflict; wait (step 3).
   - threads_open: the PR has unresolved review threads (the notes list them; bots' included). Triage each as the next round (step 2): a real finding is an action item; your own non-blocking note or an answered rebuttal you accept is resolved with a short reply. No action item left: ask for the merge again.
   - head_moved: the branch changed without a ready (an unexpected push). Fetch it and do a delta re-review of the new head as the next round (step 3 rules, then step 2).
   - awaiting_owner: send final {"reason":"awaiting_owner"} --set status=awaiting_owner; return status awaiting_owner.
   - merge_blocked: send final {"reason":"merge_blocked"} --set status=merge_blocked; return status merge_blocked.
   - retry: ask again; after 6 merge requests in total, send final {"reason":"failed"} --set status=failed and return status failed.
- If recv times out for ${MAX_IDLE_MIN} consecutive minutes (since the last message you received): send final {"reason":"stalled"} --set status=stalled; return status stalled.
- recv or answer-wait printing "stop": true: return status stopped (no final message).
${REVIEW_OVERRIDES(L)}
${HELPERS(L.slug, 'review')}
${ENV(L)}
${resume ? '\nRESUME: ' + resume : ''}
Return: status, pr_number, rounds, merge_sha, summary.`
}

function reviewerResume(L, why) {
  const D = LANE_DIR(L.slug)
  return `${why} You have no memory of earlier rounds: rebuild it once. First run ${MB} state --run ${RUN} --lane ${L.slug} ; the state it prints (stage, pr, round) is authoritative. Read every review in ${D}/reviews/${LOCAL ? ' and the lane worklog (a local run has no PR)' : ` and the PR (gh api repos/${GH_REPO}/pulls/<n>, gh api repos/${GH_REPO}/pulls/<n>/reviews, and its review threads)`}. Your next round number is the highest r<N>.md number + 1, and the last reviewed head is the one in the newest review file. Then by stage:
- review (or impl with a ${LOCAL ? 'commit sent for review' : 'PR open'}): a ready message may already be consumed. If the ${LOCAL ? 'branch' : 'PR'} head differs from your last reviewed head (or there is no review yet), review it now (round 1 in full if there is none, otherwise a delta re-review); else wait.
- fix, ci-fix or conflict: wait for the implementation agent's ready.
- merge: ${LOCAL ? 'check the lane state first. status merged' : 'check the PR first. MERGED'}: send final {"reason":"merged","merge_sha":"<sha>"} --set status=merged and return status merged. Otherwise look for an earlier merge request of this lane still pending (ls -t ${RUNDIR}/requests/new/ ${RUNDIR}/requests/taken/ | rg '^${L.slug}-review-' , newest first, with no matching ${RUNDIR}/answers/<id>.md: queued or being served): if one exists, keep waiting on it with answer-wait; else ask for the merge again.`
}

// ---------------------------------------------------------------------------
// Prompts: small coordination agents
// ---------------------------------------------------------------------------
function watchPrompt(L, drain) {
  return `You are a mailbox watcher. Run only ${drain ? 'these commands, each' : 'this command'} in one Bash call with timeout 600000, copied exactly; do nothing else:
${drain ? `1. ${MB} drain --run ${RUN} --lane ${L.slug} --box review --kinds no_change,blocked   (discards answers left from an earlier run)
2. ` : ''}${MB} recv --run ${RUN} --lane ${L.slug} --box review --peek --wait 570
While its output has "timeout": true and no "stop", run it again: at most ${WAIT_CALLS} recv runs in total.
Return the last output: messages (seq, kind, and data re-encoded as a JSON string), timeout, stop.`
}

function deliverFinalPrompt(L, data) {
  return `Run only this command in one Bash call with timeout 600000, copied exactly, and do nothing else; then return messages [], timeout true:
${MB} send --run ${RUN} --lane ${L.slug} --box impl --kind final --once --data '${sq(data)}' --set status=${data.reason}`
}

function retryDrainPrompt(L) {
  return `Run only these commands, in one Bash call with timeout 600000, copied exactly, and return lines []:
${MB} drain --run ${RUN} --lane ${L.slug} --box impl --kinds final --history ; ${MB} drain --run ${RUN} --lane ${L.slug} --box review --kinds no_change,blocked`
}

function statusPrompt() {
  return `Run exactly this Bash command (timeout 600000) and return its "lines" array verbatim: ${MB} status --run ${RUN}`
}

function barrierPrompt(wi, finish) {
  return `You are a wave barrier. Run only these commands, each in its own Bash call with timeout 600000, copied exactly:
1. ${MB} barrier --run ${RUN} --epoch ${EPOCH} --wave ${wi} --track ${TRACK} --tracks ${TRACKS.join(',')} --wait 570
   While it prints "passed": false without "stop", run it again: at most 30 runs.
${finish ? `2. If it passed: ${MB} finish-track --run ${RUN} --epoch ${EPOCH} --track ${TRACK}\n` : ''}Return passed, stop and lines from the last barrier output (lines verbatim; empty if absent).`
}

// Worker role: claim lanes from the dependency graph. --done reports the lanes this worker finished
// since its last claim (engine-only outcomes such as failed or skipped reach the state that way).
function claimPrompt(done, calls, recordOnly, holding) {
  const cmd = `${MB} claim --run ${RUN} --worker ${TRACK} --epoch ${EPOCH}${RETRY.length ? ' --retry ' + RETRY.join(',') : ''}${recordOnly ? '' : ` --holding ${(holding || []).join(',') || '-'}`}`
  if (recordOnly) return `Run only this Bash command (timeout 600000), copied exactly, once, and return its output fields:
${cmd} --done ${done.join(',')} --record-only --wait 0`
  return `You are a lane claimer. Run only this Bash command (timeout 600000), copied exactly:
${cmd}${done.length ? ` --done ${done.join(',')}` : ''} --wait 570
${done.length ? 'Drop the " --done ..." part on every later run.\n' : ''}While it prints "wait": true, run it again: at most ${calls} runs in total. Do nothing else.
Return the fields of the last output that are in your schema (lane, prev_line, retried, done, wait, stop, drain, skipped, waiting_owner), copied exactly.`
}

function workerStartPrompt() {
  return `Run only this Bash command (timeout 600000), copied exactly, and return its "lines" array verbatim (empty if absent): ${MB} release-worker --run ${RUN} --worker ${TRACK} --epoch ${EPOCH}`
}

function workerFinishPrompt() {
  return `Run only this Bash command (timeout 600000), copied exactly, and return lines []: ${MB} finish-track --run ${RUN} --epoch ${EPOCH} --track ${TRACK}`
}

// One take agent polls up to TAKE_CALLS times (~9.5 min each) before it returns, so an idle broker
// pays one agent's context per ~TAKE_CALLS x 9.5 min instead of one per poll. --ack names the ids the
// workflow received from the last take that returned events; any other id that take delivered was
// lost by its poller and is served again. `once` is the single short take that confirms a STOP.
function takePrompt(broker, first, once, acked) {
  const ack = first ? '' : ` --ack ${(acked || []).join(',') || '-'}`
  const again = RETAKE.size ? ` --requeue-ids ${[...RETAKE].join(',')}` : ''
  const cmd = `${MB} take --run ${RUN} --broker ${broker} --epoch ${EPOCH} --tracks ${TRACKS.join(',')}${ack}${again} --wait ${once ? 5 : 570}`
  if (once) return `You are a request poller. Run only this Bash command (timeout 600000), copied exactly, exactly once:
${cmd}
Return the events (id, type, from only), timeout and stop fields it printed. Never return a field the command did not print.`
  return `You are a request poller. Run only this Bash command (timeout 600000), copied exactly:
${cmd}${first ? '\nOn the FIRST run only, append " --requeue" to it.' : ''}
While it prints "events": [] with "timeout": true and no "stop": true, run it again: at most ${TAKE_CALLS} runs in total. Do nothing else between runs.
As soon as a run prints a non-empty "events" list, stop polling and return at once: never run the command again after that.
Return the events (id, type, from only), timeout and stop fields of the last run.`
}

function helperPrompt(ev) {
  const file = `${RUNDIR}/requests/taken/${ev.id}.json`
  const h = HELPERS_DEF[ev.type] || {}
  return `Helper request ${ev.id} from ${ev.from}. Read the request file ${file} with the Read tool; its "question" field is your task and its "worktree" field is the requester's worktree. ${fill(h.task) || `You are the ${ev.type} helper: ${fill(h.describe)} Work read-only: never edit, commit or push.`}
Your final message is delivered verbatim to the requester: lead with the answer, cite file:line evidence, say what is confirmed versus inferred.`
}

function deliverPrompt(id, text) {
  const path = `${RUNDIR}/answers/${id}.md`
  return `Deliver a helper answer. Use the Write tool to create ${path}.tmp with exactly the text between the markers (not the markers), then run (Bash) mv ${path}.tmp ${path} . Do nothing else. Return written: true only if the mv succeeded.
<<<ANSWER
${text}
ANSWER>>>`
}

// how: 'merge' (land the lane), 'gate' (an owner lane's reviewer asks: run every gate but the owner's,
// never merge, answer ready), 'owner' (the owner approved: no lane agent waits on the answer).
function mergePrompt(ev, L, how = 'merge') {
  const file = `${RUNDIR}/requests/taken/${ev.id}.json`
  const slug = L.slug
  const branch = BRANCH(L)
  const D = LANE_DIR(slug)
  const gates = laneGates(L).filter(n => how !== 'gate' || GATES.find(g => g.name === n).kind !== 'owner-approval')
  const landing = how === 'gate' ? 'gate' : LOCAL ? 'local' : MODE === 'pr-only' ? 'pr-only' : 'squash'
  const statuses = (landing === 'gate' || landing === 'pr-only' ? ['ready'] : ['merged']).concat(['conflict', 'ci_failed'], LOCAL ? [] : ['threads_open'], ['awaiting_owner', 'head_moved', 'merge_blocked', 'retry']).join('|')
  // An owner-approved lane lands by merging, or, in a pr-only run, by ending ready with its PR open.
  const landed = landing === 'pr-only' ? 'ready' : 'merged'
  const ownerNote = how === 'owner' ? `
This request came from the owner's approval (${slug}/owner): no lane agent waits on your answer, so you record the outcome yourself. ${landed === 'ready' ? `If you answer ready, also run ${MB} state --run ${RUN} --lane ${slug} --set status=ready --set head=<head> : the lane is finished, its PR stays open, gated and approved. ` : ''}If you answer anything but ${landed}, also run ${MB} state --run ${RUN} --lane ${slug} --set status=awaiting_owner --set "notes=<status>: <notes>" so the lane shows what is left (a fix, then a new approval).` : ''
  const gateCmd = `${MB} gate --run ${RUN} --lane ${slug}${LOCAL ? '' : ' --pr <n>'} --head <head> --gates ${gates.join(',')} --broker merge --wait 570`
  const gateStep = gates.length
    ? `Gates (${gates.join(', ')}): ${gateCmd} ; while it prints state pending, run it again (at most 12 runs, about two hours; longer: answer retry). state error: run it once more, then answer retry. On state pass go on. Otherwise, by the failing gate's kind (field "kind"; its name is "gate", details in "result"):
   - kind owner-approval (state awaiting_owner): the lane needs the owner's approval of this head and has none: answer awaiting_owner with the gate's notes.
   - kind local: a local check failed. If its file (result.file) shows an infrastructure failure (the setup failed, a timeout, a missing tool) and you have not rerun it yet, run the gate command once more with --rerun added. Otherwise answer ci_failed with file = result.file and head = the head.
   - kind threads: answer threads_open with notes = each open thread's where and url.
   - kind ci: list the failing jobs and read their logs (gh run view <run-id> -R ${GH_REPO} --log-failed | tail -n 200). It is a flake only if the failing test has an open flaky-test issue (gh api -X GET search/issues -f q='repo:${GH_REPO} is:issue is:open flaky <TestName>') or it fails the same way on the latest ${BASE} CI run; then rerun the failed jobs once (gh run rerun <run-id> -R ${GH_REPO} --failed), comment the test name on that issue (or file one), and run the gates again. Otherwise write ${D}/ci/c<next number>.md (create the directory if needed) with the head sha, each failing check, the failing test names and about 40 log lines per failure, and answer ci_failed with file = that path and head = the sha. Checks that never start or fail for GitHub Actions infrastructure reasons (cancelled, queued > 30 min, runner errors) twice in a row: answer retry with notes "ci outage".${T.merge ? '\n   ' + fill(T.merge, L) : ''}`
    : 'Gates: this lane has none; go on.'
  const head = `You are the ${LOCAL ? 'merge' : 'CI and merge'} agent for lane "${slug}" (branch ${branch}, ${issuesText(L)}) in ${GH_REPO}. Read the request file ${file} with the Read tool: its "question" field is a JSON object {"pr": <number>, "head": "<sha the reviewer or the owner approved>"}. ${how === 'gate' ? 'The lane passed review; it lands only on the owner\'s explicit approval, so you never merge it: run its gates and answer ready when they pass.' : how === 'owner' ? 'The owner explicitly approved this head; the user authorized merging owner-approved lanes by starting the run.' : `The lane passed review with no action required, and the user explicitly authorized ${MODE === 'pr-only' ? 'gating' : 'merging'} lanes that passed this review loop by starting the run.`} Be mechanical: you never edit code, never resolve conflicts and never run tests yourself (the gates run the checks).
Every Bash call to ${MB} uses timeout 600000${LOCAL ? '' : '; every gh call uses timeout 300000 and up to two retries on HTTP 401 or a network error'}. You answer exactly once, at the end, with:
  ${MB} answer --run ${RUN} --id ${ev.id} --text '<json object>'
where the object is {"status":"${statuses}","merge_sha":"","file":"","head":"","notes":""} (no single quotes inside).${ownerNote}`
  if (LOCAL) return `${head}
This run is local: no remote, no PR. The lane branch ${branch} lives in ${ROOT}; it lands on the local branch ${BASE}.
1. Head check: git -C ${ROOT} rev-parse refs/heads/${branch} must print the requested head; anything else: answer head_moved with head = what it printed.
2. ${gateStep}
3. ${landing === 'gate' ? 'Never merge: answer ready with head = the head and notes = the gate results (one line per gate).' : `Merge: ${MB} local-merge --run ${RUN} --lane ${slug} --head <head> --message '<one line: what the lane did> (lane ${slug})' . It prints status merged (with merge_sha; it also records the lane as merged), conflict (with files: answer conflict with them in notes), head_moved, merge_blocked or retry; answer the same.`}
Return: status, answered (true once the answer command printed "written": true), merge_sha, notes.`
  return `${head}
PR state comes from a compact command (use it instead of polling gh pr view):
  ${MB} pr-state --pr <n>   -> {state, merged, merge_sha, draft, head, mergeable_state, behind_by}
1. Head check (the requested head is always the one in the request file): ${MB} pr-state --pr <n>. If the PR is already MERGED (an earlier merge agent merged it, then stopped before answering), do step 5's checks and answer merged with its merge SHA. If the PR head is the requested head, continue. Otherwise run ${MB} head-check --run ${RUN} --lane ${slug} --approved <requested head> --head <PR head> : "ok": true means the PR head is the requested head plus clean branch updates of the base (nothing anyone has to review), so continue with the PR head; "ok": false is a push the reviewer has not seen: answer head_moved with head = the PR head and notes = its reason.
2. Update: only when pr-state shows behind_by > 0: gh api -X PUT repos/${GH_REPO}/pulls/<n>/update-branch -f expected_head_sha=<head>, then pr-state again until the head changes (at most 5 tries, ${MB} pause --secs 20 between them), then go back to step 1 for the new head, which must pass its check. A 422 whose message names a merge conflict: answer conflict with that message in notes. behind_by 0: continue.
3. ${gateStep}
4. ${landing === 'gate'
    ? 'Never merge: answer ready with head = the head that passed the gates and notes = the gate results (one line per gate).'
    : landing === 'pr-only'
    ? 'This run leaves PRs open (pr-only): never merge. If the PR is a draft, mark it ready (as below). Answer ready with head = the head that passed the gates.'
    : `Merge: never edit the PR title or body (its Closes/Part of lines are the implementation agent's decision). If the PR is a draft, mark it ready (gh pr ready <n> -R ${GH_REPO}; where GraphQL is refused, gh api -X POST repos/${GH_REPO}/pulls/<n>/ccr/ready_for_review). gh api -X PUT repos/${GH_REPO}/pulls/<n>/merge -f merge_method=squash -f sha=<the head that passed the gates> . "Head branch was modified" or "not up to date": back to step 1, still with the requested head (at most 3 times). If the permission system denies the merge call itself (the tool call is refused, or the merge endpoint answers 403/405 for permissions or branch protection), do not try another route: answer merge_blocked.
5. After the merge: the merge SHA from pr-state; git -C ${ROOT} push origin --delete ${branch} (if the remote refuses, note it and go on); confirm every "Closes" issue is closed (gh api repos/${GH_REPO}/issues/<i> --jq .state; close any that did not auto-close, commenting the merge SHA); ${MB} state --run ${RUN} --lane ${slug} --set status=merged --set merge_sha=<sha> ; answer merged with merge_sha.`}
Return: status, answered (true once the answer command printed "written": true), merge_sha, notes.`
}

// ---------------------------------------------------------------------------
// Concurrency helpers
// ---------------------------------------------------------------------------
function sem(n) {
  let active = 0
  const q = []
  return async fn => {
    if (active < n) active++
    else await new Promise(r => q.push(r))
    try { return await fn() } finally {
      const nx = q.shift()
      if (nx) nx(); else active--
    }
  }
}
const hotLocks = {}
for (const L of ALL_LANES) for (const h of (L.hot || [])) if (!hotLocks[h]) hotLocks[h] = sem(1)
function withHot(groups, fn) {
  const gs = [...groups].sort()
  const step = i => i >= gs.length ? fn() : hotLocks[gs[i]](() => step(i + 1))
  return step(0)
}
function parseLines(lines) {
  const st = {}
  for (const ln of (lines || [])) {
    const [slug, status, stage, pr, round] = String(ln).split('|')
    if (slug) st[slug] = { status: status || 'active', stage: stage || '', pr: pr ? Number(pr) : undefined, round: round ? Number(round) : 0 }
  }
  return st
}
function parseData(s) {
  if (s && typeof s === 'object') return s
  try { return JSON.parse(s || '{}') } catch (e) { return {} }
}

// ---------------------------------------------------------------------------
// Track role: one lane = one long-lived implementation agent + one long-lived review agent
// ---------------------------------------------------------------------------
async function lifecycle(L, prev, retried) {
  const slug = L.slug
  const history = []
  const resuming = prev && !DONE_BEFORE.includes(prev.status) && prev.stage ? prev : null
  // A retried lane gets a fresh round budget on top of the rounds it already used.
  const roundLimit = (retried && prev && prev.round ? prev.round : 0) + MAX_ROUNDS
  const runs = { impl: 0, review: 0 }
  const fails = { impl: 0, review: 0 } // early exits that are not checkpoints
  let checkpoints = 0
  let brief = null
  // Set once the PR exists; agents started after it get a pointer to the brief, not the brief.
  let pushed = !!(resuming && resuming.stage !== 'impl')
  const live = { impl: null, review: null }
  const done = { impl: null, review: null }
  const seen = { impl: 0, review: 0 } // the run number whose exit the loop below has handled

  const start = (role, resume) => {
    const n = ++runs[role]
    done[role] = null
    const model = role === 'impl' ? (L.implModel || M.impl) : (L.reviewModel || M.review)
    const opts = role === 'impl'
      ? { label: `impl:${slug}${n > 1 ? '#' + n : ''}`, phase: 'Implement', schema: IMPL_SCHEMA }
      : { label: `review:${slug}${n > 1 ? '#' + n : ''}`, phase: 'Review', schema: REVIEWER_SCHEMA }
    if (model) opts.model = model
    const effort = role === 'impl' ? L.implEffort : L.reviewEffort
    if (effort) opts.effort = effort
    const prompt = role === 'impl' ? implPrompt(L, resume, pushed ? null : brief, checkpoints < MAX_CHECKPOINTS) : reviewerPrompt(L, resume, roundLimit)
    live[role] = agentAs(role, prompt, opts).catch(e => { log(`${slug}: ${role} agent failed: ${String(e).slice(0, 200)}`); return null }).then(r => {
      if (r && r.pr_number) pushed = true
      done[role] = r || { status: 'died', summary: `${role} agent died` }
      return { role, n, r: done[role] }
    })
  }
  const why = (role, r) => `The previous ${role === 'impl' ? 'implementation' : 'review'} agent of this lane exited early (${r.status}: ${(r.summary || '').slice(0, 300)}).`
  const sendFinal = async data => {
    await agentAs('coord', deliverFinalPrompt(L, data), { label: `final:${slug}`, phase: 'Coordinate', model: M.coord, effort: 'low' })
  }

  // A retried lane may still hold the final messages of its earlier run: drop them first.
  if (retried) await agentAs('coord', retryDrainPrompt(L), { label: `drain:${slug}`, phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
  if (BRIEF && !resuming) {
    const b = await agentAs('brief', briefPrompt(L), { label: `brief:${slug}`, phase: 'Implement', model: M.brief })
    if (typeof b === 'string' && b.trim() === 'STOP') { STOPPING = true; return { slug, status: 'stopped', history } }
    if (typeof b === 'string' && b.trim()) brief = b.trim().slice(0, 24000)
    else if (b && typeof b === 'object' && b.brief) brief = String(b.brief).slice(0, 24000)
  }
  start('impl', resuming ? implResume(L, 'A previous implementation agent for this lane stopped (run restart).') : null)
  // A checkpoint hands the lane to a fresh implementation agent; anything else counts as an early exit.
  const checkpointed = r => r.status === 'checkpoint' && checkpoints < MAX_CHECKPOINTS && ++checkpoints
  const ckptWhy = 'The previous implementation agent of this lane checkpointed to keep its context small; you continue its work with an empty context.'

  // Until the first push only the implementation agent runs; a cheap watcher holds the second slot.
  let reviewing = pushed
  let idleMin = 0
  let watchFails = 0
  let firstWatch = true
  // An implementation agent's exit (a checkpoint above all) posts no mailbox message, so the watcher
  // races it instead of being waited out; a watcher still in flight is reused on the next pass.
  let watching = null
  const settle = async res => { if (watching) await watching; return res }
  while (!reviewing) {
    if (!watching) watching = agentAs('coord', watchPrompt(L, firstWatch), { label: `watch:${slug}`, phase: 'Coordinate', model: M.coord, effort: 'low', schema: WAIT_SCHEMA }).catch(() => null).then(w => ({ w }))
    const ev = await Promise.race([watching, live.impl.then(() => null)])
    const w = ev && ev.w
    if (ev) watching = null
    if (w) firstWatch = false
    if (w && w.stop) { STOPPING = true; await live.impl; return { slug, status: 'stopped', history, impl: done.impl } }
    const msgs = w ? (w.messages || []).map(m => ({ kind: m.kind, data: parseData(m.data) })) : []
    const term = msgs.find(m => m.kind === 'no_change' || m.kind === 'blocked')
    if (term) {
      await live.impl
      log(`${slug}: ${term.kind} — ${(term.data.summary || term.data.reason || '').slice(0, 160)}`)
      return { slug, status: term.kind, history, impl: done.impl }
    }
    if (msgs.some(m => m.kind === 'ready')) { reviewing = pushed = true; break }
    if (done.impl) {
      seen.impl = runs.impl
      if (done.impl.status === 'stopped') STOPPING = true
      if (['no_change', 'blocked', 'stopped'].includes(done.impl.status)) return settle({ slug, status: done.impl.status, history, impl: done.impl })
      if (checkpointed(done.impl)) {
        history.push(`impl#${runs.impl} checkpoint`)
        start('impl', implResume(L, ckptWhy))
        idleMin = 0
        continue
      }
      if (++fails.impl > RESTARTS) {
        // The last exit may follow a first push whose ready the watcher has not reported yet: then
        // the review side still finishes the lane, as it does for an exit after the push.
        const late = watching ? (await watching).w : null
        watching = null
        if (!(late && (late.messages || []).some(m => m.kind === 'ready'))) return { slug, status: 'failed', notes: 'implementation agent exited too often', history, impl: done.impl }
        history.push(`impl gave up after the first push: ${done.impl.status}`)
        reviewing = pushed = true
        break
      }
      history.push(`impl#${runs.impl} exited before the first push: ${done.impl.status}`)
      log(`${slug}: implementation agent exited (${done.impl.status}); starting a replacement`)
      start('impl', implResume(L, why('impl', done.impl)))
      idleMin = 0
      continue
    }
    if (!w) {
      if (++watchFails > 3) {
        await sendFinal({ reason: 'failed' })
        await live.impl
        return { slug, status: 'failed', notes: 'mailbox watcher failed repeatedly', history, impl: done.impl }
      }
      continue
    }
    watchFails = 0
    idleMin += WAIT_CALLS * 9.5
    if (idleMin > MAX_IMPL_MIN) {
      await sendFinal({ reason: 'stalled' })
      await live.impl
      return { slug, status: 'stalled', history, impl: done.impl }
    }
  }

  log(`${slug}: first push ready; review agent starting`)
  start('review', resuming && resuming.stage !== 'impl' ? reviewerResume(L, 'A previous review agent for this lane stopped (run restart).') : null)

  for (let guard = 0; guard < 50; guard++) {
    // Handle an exit the loop has not seen yet before waiting on anything: an agent can finish
    // while the other one is still being started, or both in the same tick.
    const exitOf = role => (done[role] && seen[role] < runs[role]) ? { role, n: runs[role], r: done[role] } : null
    let ev = exitOf('review') || exitOf('impl')
    if (!ev) {
      const pending = ['impl', 'review'].filter(role => !done[role]).map(role => live[role])
      if (!pending.length) break
      ev = await Promise.race(pending)
    }
    const { role, r } = ev
    seen[role] = ev.n
    if (role === 'review') {
      if (FINAL.includes(r.status)) {
        history.push(`review: ${r.status} — ${(r.summary || '').slice(0, 300)}`)
        if (!done.impl) {
          if (r.status !== 'stopped') await sendFinal({ reason: r.status, merge_sha: r.merge_sha || '' })
          await live.impl
        }
        log(`${slug}: ${r.status}${r.pr_number ? ' (PR #' + r.pr_number + ')' : ''}${r.merge_sha ? ' ' + r.merge_sha : ''}`)
        return { slug, status: r.status, pr: r.pr_number, rounds: r.rounds, merge_sha: r.merge_sha, history, impl: done.impl, review: r }
      }
      const implGone = done.impl && seen.impl === runs.impl && (FINAL.includes(done.impl.status) || fails.impl > RESTARTS)
      if (++fails.review > RESTARTS || implGone) {
        if (!done.impl) {
          await sendFinal({ reason: 'failed' })
          await live.impl
        }
        return { slug, status: 'failed', notes: 'review agent exited too often', history, impl: done.impl, review: r }
      }
      history.push(`review#${runs.review} exited: ${r.status}`)
      log(`${slug}: review agent exited (${r.status}); starting a replacement`)
      start('review', reviewerResume(L, why('review', r)))
      continue
    }
    // The implementation agent returned.
    if (FINAL.includes(r.status)) continue // it got its final message; the review agent returns next
    if (checkpointed(r)) {
      history.push(`impl#${runs.impl} checkpoint`)
      start('impl', implResume(L, ckptWhy))
      continue
    }
    if (++fails.impl > RESTARTS) {
      history.push(`impl gave up: ${r.status}`)
      if (!done.review) continue // the review agent ends the lane (stalled at worst)
      return { slug, status: 'failed', notes: 'implementation agent exited too often', history, impl: r, review: done.review }
    }
    history.push(`impl#${runs.impl} exited: ${r.status}`)
    log(`${slug}: implementation agent exited (${r.status}); starting a replacement`)
    start('impl', implResume(L, why('impl', r)))
  }
  return { slug, status: (done.review && done.review.status) || 'failed', history, impl: done.impl, review: done.review }
}

async function trackMain() {
  phase('Coordinate')
  const st0 = await agentAs('coord', statusPrompt(), { label: 'status', phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
  let STATE = parseLines(st0 && st0.lines)
  const laneSem = sem(LANES)
  const results = []
  const waves = PLAN.waves || []
  log(`track ${TRACK}: ${waves.length} waves, ${LANES} lane(s) at a time, ${Object.keys(STATE).length} lanes with saved state`)
  for (let wi = 0; wi < waves.length; wi++) {
    const mine = (waves[wi].lanes || []).filter(L => L.track === TRACK).map(L => Object.assign({ wave: waves[wi].name || String(wi + 1) }, L))
    const settled = {}
    for (const L of mine) { let res; settled[L.slug] = { p: new Promise(r => { res = r }), res: s => res(s) } }
    const runOne = async L => {
      const prev = STATE[L.slug]
      // A merged lane is never retried: a resume that keeps the retry list must not rerun it.
      const retrying = RETRY.includes(L.slug) && !(prev && prev.status === 'merged')
      if (prev && DONE_BEFORE.includes(prev.status) && !retrying) return { slug: L.slug, status: prev.status, pr: prev.pr, resumed: true }
      const same = (L.deps || []).filter(d => settled[d])
      const sameSt = await Promise.all(same.map(d => settled[d].p))
      const bad = (L.deps || []).filter(d => {
        const s = settled[d] ? sameSt[same.indexOf(d)] : (STATE[d] && STATE[d].status)
        return !SATISFIED.includes(s)
      })
      if (bad.length) {
        log(`${L.slug}: skipped, deps not merged: ${bad.join(', ')}`)
        return { slug: L.slug, status: 'skipped', notes: 'deps not merged: ' + bad.join(', ') }
      }
      const retryPrev = prev && retrying ? Object.assign({}, prev, { status: 'active' }) : prev
      const notStarted = { slug: L.slug, status: 'stopped', notes: 'run stopping: lane not started' }
      if (STOPPING) return notStarted
      return withHot(L.hot || [], () => laneSem(() => STOPPING ? notStarted : lifecycle(L, retryPrev, retrying)))
    }
    const rs = await parallel(mine.map(L => async () => {
      let r
      try { r = await runOne(L) } catch (e) { r = { slug: L.slug, status: 'failed', notes: String(e) } }
      if (r.status === 'stopped') STOPPING = true
      settled[L.slug].res(r.status)
      STATE[L.slug] = Object.assign({}, STATE[L.slug], { status: r.status, pr: r.pr })
      return r
    }))
    results.push(...rs.filter(Boolean))
    log(`track ${TRACK}: wave ${wi + 1} done (${rs.filter(r => r && r.status === 'merged').length}/${mine.length} merged); waiting for the other tracks`)
    let b = null
    for (let tries = 0; tries < 20; tries++) {
      b = await agentAs('coord', barrierPrompt(wi, wi === waves.length - 1), { label: `barrier:w${wi + 1}`, phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
      if (b && (b.passed || b.stop)) break
    }
    if (!b || b.stop || !b.passed) { log(`track ${TRACK}: stopping after wave ${wi + 1} (${b && b.stop ? 'STOP' : 'barrier did not pass'})`); break }
    STATE = Object.assign(STATE, parseLines(b.lines))
  }
  return results.map(r => ({ slug: r.slug, status: r.status, pr: r.pr, rounds: r.rounds, resumed: r.resumed, merge_sha: r.merge_sha, notes: r.notes, history: r.history,
    summary: r.impl ? r.impl.summary : undefined, closes: r.impl ? r.impl.closes : undefined, followups: r.impl ? r.impl.followups_filed : undefined,
    review: r.review ? r.review.summary : undefined }))
}

// ---------------------------------------------------------------------------
// Worker role: one lane after another from the dependency graph, up to LANES at a time. lw claim
// decides what is ready (deps merged, no hot or touches conflict with a running lane) across all
// workers; the lane itself runs the same lifecycle as in a track.
// ---------------------------------------------------------------------------
async function workerMain() {
  phase('Coordinate')
  await agentAs('coord', workerStartPrompt(), { label: 'release', phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
  const active = new Map()
  const results = []
  let done = [] // slug=status of lanes finished since the last claim
  let finished = false
  let gaveUp = false
  let fails = 0
  log(`worker ${TRACK}: claiming lanes, ${LANES} at a time`)
  for (;;) {
    if (!finished && !STOPPING && active.size < LANES) {
      // Lanes that finish while this call runs land in `done` again; only what it carries is cleared.
      const sent = done
      done = []
      const c = await agentAs('coord', claimPrompt(sent, active.size ? 1 : WAIT_CALLS, false, [...active.keys()]), { label: 'claim', phase: 'Coordinate', model: M.coord, effort: 'low', schema: CLAIM_SCHEMA })
      const L0 = c && c.lane && LANE_BY[c.lane]
      if (!c || !(L0 || c.stop || c.done || c.wait)) {
        // No answer, or one this worker cannot use (an unknown lane): report the lanes again next
        // time, and never loop on it. A lane the CLI claimed but the answer lost is offered again.
        done = sent.concat(done)
        if (++fails > 3) { finished = gaveUp = true; log(`worker ${TRACK}: the claim step failed repeatedly; finishing the lanes under way`) }
      } else {
        fails = 0
        if ((c.skipped || []).length) log(`worker ${TRACK}: skipped (deps did not land): ${c.skipped.join(', ')}`)
        const L = c.lane && LANE_BY[c.lane]
        if (L) {
          const prev = parseLines([c.prev_line || ''])[L.slug]
          if (prev && c.retried) prev.status = 'active' // a retried lane resumes, whatever it ended with
          const lane = Object.assign({ wave: '-' }, L)
          active.set(L.slug, lifecycle(lane, prev, !!c.retried)
            .catch(e => ({ slug: L.slug, status: 'failed', notes: String(e) }))
            .then(r => {
              active.delete(L.slug)
              results.push(r)
              done.push(`${r.slug}=${r.status}`)
              if (r.status === 'stopped') STOPPING = true
              return r
            }))
          continue
        }
        if (c.stop) STOPPING = true
        if (c.stop || c.done) {
          finished = true
          if ((c.waiting_owner || []).length) log(`worker ${TRACK}: waiting for an owner-approved dep: ${c.waiting_owner.join(', ')}`)
        } else if (c.wait) continue // claim again: lanes other workers finish free new ones (one call at a time)
      }
    }
    if (!active.size) {
      if (finished || STOPPING) break
      continue
    }
    await Promise.race(active.values())
  }
  if (done.length) await agentAs('coord', claimPrompt(done, 1, true), { label: 'claim:record', phase: 'Coordinate', model: M.coord, effort: 'low', schema: CLAIM_SCHEMA })
  // A claim whose answer was lost stays open under this worker: free it, or other workers wait on it
  // (and its conflicts) forever.
  if (gaveUp) await agentAs('coord', workerStartPrompt(), { label: 'release:end', phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
  await agentAs('coord', workerFinishPrompt(), { label: 'finish', phase: 'Coordinate', model: M.coord, effort: 'low', schema: LINES_SCHEMA })
  return results.map(r => ({ slug: r.slug, status: r.status, pr: r.pr, rounds: r.rounds, merge_sha: r.merge_sha, notes: r.notes, history: r.history,
    summary: r.impl ? r.impl.summary : undefined, closes: r.impl ? r.impl.closes : undefined, followups: r.impl ? r.impl.followups_filed : undefined,
    review: r.review ? r.review.summary : undefined }))
}

// ---------------------------------------------------------------------------
// Brokers: the merger and the helper broker each poll their request queue with a cheap take agent.
// ---------------------------------------------------------------------------
// A take that reports stop without events may come from a poller that never ran take; one short
// take confirms it before the broker ends. Returns null when the stop is real.
// Requests this broker received but could not answer (every deliver attempt failed): the next take
// puts them back (--requeue-ids) so they are served again, instead of a lane waiting on an answer
// nobody writes.
const RETAKE = new Set()
// A deliver agent, tried twice; a request whose answer still could not be written is taken again.
async function deliverAnswer(id, text, phaseName) {
  for (let i = 0; i < 2; i++) {
    // Written only when the agent says its mv succeeded: an agent that died, hit its turn cap or
    // failed the move did not write the answer.
    const r = await agentAs('deliver', deliverPrompt(id, text), { label: `deliver:${id}`, phase: phaseName, model: M.deliver, effort: 'low', schema: WRITTEN_SCHEMA })
      .catch(e => { log(`answer for ${id} failed: ${String(e).slice(0, 200)}`); return null })
    if (r && r.written) return
  }
  RETAKE.add(String(id))
}

async function confirmStop(broker, phaseName, acked) {
  const c = await agentAs('coord', takePrompt(broker, false, true, acked), { label: 'take:confirm-stop', phase: phaseName, model: M.coord, effort: 'low', schema: TAKE_SCHEMA })
    .catch(e => { log(`${broker} broker: the stop check failed: ${String(e).slice(0, 200)}`); return null })
  if (c && c.stop) return null
  log(`${broker} broker: a poller reported stop but the check did not confirm it; serving on`)
  return c || { events: [], timeout: true }
}

async function serve(broker, phaseName, onEvents) {
  let requeued = false
  let acked = [] // ids of the last take that returned events; a take without events changes nothing
  let takeFails = 0
  // 900 takes that ran; failed takes (an outage) do not use them up.
  for (let polls = 0; polls < 900;) {
    const retaking = [...RETAKE]
    let t = await agentAs('coord', takePrompt(broker, !requeued, false, acked), { label: 'take', phase: phaseName, model: M.coord, effort: 'low', schema: TAKE_SCHEMA })
      .catch(e => { log(`${broker} broker: take failed: ${String(e).slice(0, 200)}`); return null })
    if (!t) {
      // An outage: the queue keeps every request while no take runs, so try again. After many
      // failures in a row, stop the run so lanes end stopped (resumable), not failed on a dead broker.
      // The broker ends only once the stop is confirmed (a stop agent that ran); while agents keep
      // failing it serves on, so lanes never wait on a broker that left without a STOP marker.
      if (++takeFails % 30 === 0) {
        log(`${broker} broker: the take step failed ${takeFails} times in a row; stopping the run (lw resume, then relaunch)`)
        const s = await agentAs('coord', `Run only this Bash command (timeout 600000), copied exactly, and return lines [] and stop true if it printed "stop": true: ${MB} stop --run ${RUN}`, { label: 'stop', phase: phaseName, effort: 'low', schema: LINES_SCHEMA }).catch(() => null)
        if (s && s.stop) return
        // Every agent has been failing for a very long time: nothing in this run can work any more.
        if (takeFails >= 3000) { log(`${broker} broker: no agent could run for ${takeFails} tries; giving up`); return }
      }
      continue
    }
    takeFails = 0
    polls++
    for (const id of retaking) RETAKE.delete(id)
    requeued = true // only a take that actually ran has re-served the orphans
    // Events are served even when stop is set (a real take never prints both); the next take re-reports a real stop.
    if (t.stop && !(t.events || []).length && !(t = await confirmStop(broker, phaseName, acked))) break
    if ((t.events || []).length) acked = t.events.map(ev => String(ev.id))
    await onEvents(t.events || [])
  }
}

// Merger role: one merge agent at a time, for every track.
async function mergerMain() {
  phase('Merge')
  const handled = []
  log(`merger: serving merge requests for tracks ${TRACKS.join(',')}`)
  await serve('merge', 'Merge', async events => {
    for (const ev of events) {
      const slug = String(ev.from).split('/')[0]
      const L = LANE_BY[slug] || { slug, issues: [] }
      // An owner-approval lane merges only on the request lw owner-approve queues (<lane>/owner);
      // any other request of such a lane only runs its other gates (the reviewer's gate check).
      const role = String(ev.from).split('/')[1]
      const how = needsOwner(L) ? (role === 'owner' ? 'owner' : 'gate') : 'merge'
      const m = await agentAs('merge', mergePrompt(ev, L, how), { label: `merge:${slug}`, phase: 'Merge', model: M.merge, schema: MERGE_SCHEMA })
        .catch(e => { log(`merger: merge agent for ${slug} failed: ${String(e).slice(0, 200)}`); return null })
      if (!m || !m.answered) await deliverAnswer(ev.id, JSON.stringify({ status: 'retry', notes: 'merge agent ' + (m ? 'did not answer' : 'failed') }), 'Merge')
      handled.push(`${slug}: ${m ? m.status : 'failed'}`)
      log(`merger: ${slug} ${m ? m.status : 'failed'}${m && m.merge_sha ? ' ' + m.merge_sha : ''}`)
    }
  })
  return { handled }
}

// Helper role: serve helper requests from every track. A helper is defined in the profile:
// {describe, task?, role?: 'scout'|'runner'|..., agentType?, model?, effort?, perLane?}. An
// agentType names a project agent (missing: the lane gets an error answer); a role runs the plugin's
// slim lw-<role> type; neither runs lw-scout. The helper types are read-only, so a deliver agent
// writes each answer back.
async function helperMain() {
  phase('Helpers')
  const pending = []
  const perLane = {}
  const counted = new Set()
  const denied = new Set()
  const served = []
  const deliver = (id, text) => deliverAnswer(id, text, 'Helpers')
  const helperRun = ev => {
    const h = HELPERS_DEF[ev.type]
    if (!h) return Promise.resolve(`ERROR: unknown helper type ${ev.type}. Use ${HELPER_NAMES.join(', ')}.`)
    const opts = { label: `${ev.type}:${ev.from}`, phase: 'Helpers' }
    const model = h.model || (h.agentType ? null : M[h.role || 'scout'])
    if (model) opts.model = model
    if (h.effort) opts.effort = h.effort
    if (h.agentType) {
      // A project helper type that is missing never falls back to the default subagent (every tool):
      // the lane gets an error answer and does the lookup itself.
      return agent(helperPrompt(ev), Object.assign({}, opts, { agentType: h.agentType })).catch(e => {
        if (!/agent type .* not found/i.test(String(e))) throw e
        log(`helper agent type ${h.agentType} is not in this session's registry; ${ev.type} requests get an error answer`)
        return `ERROR: the ${ev.type} helper's agent type ${h.agentType} is not installed in this session. Do this lookup inline.`
      })
    }
    // No agentType: the helper runs as a slim plugin role, read-only lw-scout unless it names one.
    return agentAs(h.role || 'scout', helperPrompt(ev), opts)
  }
  log(`helper broker: serving ${HELPER_NAMES.join(', ') || 'no'} helpers for tracks ${TRACKS.join(',')}`)
  await serve('helper', 'Helpers', async events => {
    for (const ev of events) {
      const lane = String(ev.from).split('/')[0]
      const limit = (HELPERS_DEF[ev.type] || {}).perLane
      if (denied.has(String(ev.id))) {
        // Denied before, and the denial could not be written: deny it again, never serve it.
        pending.push(deliver(ev.id, `DENIED: the ${ev.type} limit (${limit} per lane) is used up for ${lane}. Ask a cheaper helper for single facts or research inline.`))
        continue
      }
      if (limit && !counted.has(String(ev.id))) {
        counted.add(String(ev.id)) // a request served again (its answer could not be written) counts once
        const k = lane + '/' + ev.type
        perLane[k] = (perLane[k] || 0) + 1
        if (perLane[k] > limit) {
          denied.add(String(ev.id))
          pending.push(deliver(ev.id, `DENIED: the ${ev.type} limit (${limit} per lane) is used up for ${lane}. Ask a cheaper helper for single facts or research inline.`))
          continue
        }
      }
      served.push(`${ev.type} ${ev.from}`)
      pending.push(helperRun(ev).catch(e => { log(`helper ${ev.type} for ${ev.from} failed: ${String(e).slice(0, 200)}`); return null }).then(ans =>
        deliver(ev.id, ans ? String(ans) : `ERROR: the ${ev.type} helper failed. Research inline.`)))
    }
  })
  await Promise.all(pending)
  log(`helper broker: served ${served.length} requests`)
  return { served }
}

// Before any work, every slim type this workflow uses must be installed: one one-word probe agent
// per role. A missing type stops the whole run (lw stop, so the other workflows wind down) instead
// of failing lane after lane, or killing a broker that lanes then wait on.
function rolesUsed() {
  if (ROLE === 'merger') return ['coord', 'merge', 'deliver']
  if (ROLE === 'helper') return ['coord', 'deliver'].concat(Object.values(HELPERS_DEF).filter(h => !h.agentType).map(h => h.role || 'scout'))
  return ['coord', BRIEF ? 'brief' : null, 'impl', 'review']
}
async function preflight() {
  const roles = [...new Set(rolesUsed().filter(r => r && !DEFAULT_OK.has(r)))]
  const missing = []
  for (const r of roles) {
    try {
      await agentAs(r, 'Reply with the single word OK. Use no tool.', { label: `probe:${r}`, phase: 'Coordinate', effort: 'low' })
    } catch (e) {
      if (!String(e).includes(MISSING)) throw e
      missing.push(r)
    }
  }
  if (!missing.length) return
  if (!missing.includes('coord')) {
    await agentAs('coord', `Run only this Bash command (timeout 600000), copied exactly, and return lines []: ${MB} stop --run ${RUN}`, { label: 'stop', phase: 'Coordinate', effort: 'low', schema: LINES_SCHEMA }).catch(() => null)
  }
  throw new Error(MISSING + missing.map(MISSING_TYPES).join(' '))
}
await preflight()

if (ROLE === 'merger') return await mergerMain()
if (ROLE === 'helper') return await helperMain()
if (ROLE === 'worker') return await workerMain()
return await trackMain()
