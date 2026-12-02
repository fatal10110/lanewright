// The run context: the arguments and the resolved profile, read once per run by initContext.
// Every value derived from args is a module binding set by initContext; the bundle evaluates once
// per Workflow run, so these bindings are per-run state.
import { log } from './runtime.ts'

// ---------------------------------------------------------------------------
// Arguments: {run, epoch, role: 'track'|'merger'|'helper', track, plan, profile, ...}
// `profile` is the resolved project profile that `lw profile` prints. Every project-specific word
// of every prompt comes from it; this file holds only the protocol.
// ---------------------------------------------------------------------------

export let
  A: any, P: any, T: any, ROOT: any, GH_REPO: any, WT: any, STATE: any, TOOL: any, RUN: any,
  ROLE: any, PLAN: any, BASE: any, GRAPH: any, TRACKS: any, TRACK: any, RUNDIR: any, M: any,
  AT: any, DEFAULT_OK: any, TRIED: any, SLOTS: any, LANES: any, MAX_ROUNDS: any,
  REVIEW_CI_FIXES: any, WAIT_CALLS: any, TAKE_CALLS: any, MAX_IDLE_MIN: any, MAX_IMPL_MIN: any,
  RESTARTS: any, BRIEF: any, MAX_CHECKPOINTS: any, EPOCH: any, RETRY: any, HELPERS_DEF: any,
  MODE: any, LOCAL: any, STOPPING: any, MB: any, ALL_LANES: any, LANE_BY: any, BASE_REF: any,
  CTX: any, GATES: any, SKILL_DIR: any, HELPER_NAMES: any, DECISIONS: any, RETAKE: any

export function setStopping(v: boolean) {
  STOPPING = v
}

export function initContext(args: any) {
  A = args || {}
  P = A.profile || {}
  T = P.text || {}
  ROOT = P.root
  GH_REPO = P.repo
  WT = P.worktrees
  STATE = P.state
  TOOL = P.cli
  RUN = A.run
  ROLE = A.role === 'broker' ? 'helper' : (A.role || (Array.isArray((A.plan || {}).lanes) ? 'worker' : 'track'))
  PLAN = A.plan || {}
  // A plan's base (an integration branch) wins over the profile's for its run.
  BASE = PLAN.base || P.base || 'main'
  // A plan is waves and tracks, or a dependency graph (`lanes` with deps) that worker workflows
  // claim lanes from (lw claim). Workers stand in for tracks in the brokers' end condition.
  GRAPH = Array.isArray(PLAN.lanes)
  TRACKS = GRAPH ? (A.workers || ['w1']) : (PLAN.tracks || [])
  TRACK = GRAPH ? A.worker : A.track
  RUNDIR = STATE + '/' + RUN
  // Models per role. Nothing is hard-coded here: a role the profile (or args.models) does not name runs
  // on its agent type's own model (agents/lw-<role>.md). impl/review: a lane's implModel/reviewModel
  // overrides them for that lane.
  M = Object.assign({ merge: null, coord: null, deliver: null, scout: null, runner: null, brief: null, impl: null, review: null }, P.models || {}, A.models || {})
  AT = Object.fromEntries(ROLES.map(r => [r, ['lanewright:lw-' + r, 'lw-' + r]]))
  DEFAULT_OK = new Set()
  for (const [r, t] of Object.entries(Object.assign({}, P.agentTypes || {}, A.agentTypes || {}))) {
    AT[r] = t ? ([] as any[]).concat(t) : []
    if (!AT[r].length) DEFAULT_OK.add(r)
  }
  TRIED = Object.fromEntries(Object.entries(AT).map(([r, t]: any) => [r, t.slice()]))
  SLOTS = A.slots || 2
  LANES = A.lanesPerTrack || Math.max(1, Math.floor(SLOTS / 2))
  MAX_ROUNDS = A.maxRounds || 8
  REVIEW_CI_FIXES = A.reviewCiFixes !== false
  // lw-coord's turn cap (40) bounds one agent's polls: a few turns go to the output and a first drain.
  WAIT_CALLS = Math.min(A.waitCalls || 6, 30)
  TAKE_CALLS = Math.min(A.takeCalls || 6, 30)
  MAX_IDLE_MIN = A.maxIdleMin || 240
  // Before the first push the implementation agent is working, not idle: it gets its own budget.
  MAX_IMPL_MIN = A.maxImplMin || 720
  RESTARTS = A.restarts === undefined ? 2 : A.restarts
  // A lane brief (a cheap scout gathers the lane's issues, references, code anchors and commands)
  // before the implementation agent starts, so the expensive agent does not explore with dozens of lookups.
  BRIEF = A.brief !== false
  // An implementation agent returns "checkpoint" to hand over to a fresh agent with an empty context;
  // checkpoints are not failures and do not use the restart budget.
  MAX_CHECKPOINTS = A.maxCheckpoints === undefined ? 6 : A.maxCheckpoints
  EPOCH = String(A.epoch || '1')
  RETRY = A.retry || []
  HELPERS_DEF = P.helpers || {}
  // How a clean lane lands: squash (merge the PR), pr-only (leave it open, reviewed and gated: status
  // ready), local (no remote: squash the lane branch into the local base with lw local-merge).
  MODE = PLAN.integrate || P.integrate || 'squash'
  LOCAL = MODE === 'local'
  // Set once any lane of this track has seen STOP: lanes not started yet then return without starting.
  STOPPING = false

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
  for (const L of GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap((w: any) => w.lanes || [])) {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(L.slug || '')) throw new Error(`bad lane slug ${JSON.stringify(L.slug)}: run lw validate on the plan`)
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(RUN) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(EPOCH)) throw new Error('args.run and args.epoch must be simple names')
  if (LANES * 2 > SLOTS) log(`warning: ${LANES} lanes need ${LANES * 2} agent slots but slots=${SLOTS}; lanes will stall on the concurrency cap`)

  MB = `node ${TOOL} --state ${STATE}`
  ALL_LANES = GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap((w: any) => w.lanes || [])
  LANE_BY = Object.fromEntries(ALL_LANES.map((l: any) => [l.slug, l]))
  // What lanes branch from and compare against: the remote base, or in local mode the local branch.
  BASE_REF = LOCAL ? BASE : `origin/${BASE}`

  // Profile text: {{name}} placeholders are filled from the run (and, in lane prompts, the lane).
  CTX = { ...(P.paths || {}), root: ROOT, repo: GH_REPO, base: BASE, worktrees: WT, state: STATE, run: RUN, rundir: RUNDIR, lw: MB, tools: P.toolsDir || '' }
  // Gates: what must pass on a head before the lane lands. A gate applies to a lane when it has no
  // `when`, its `when` matches, or the lane lists it in its own `gates`.
  GATES = (P.gates || (LOCAL ? [] : [{ name: 'ci', kind: 'ci' }])).map((g: any) => (typeof g === 'string' ? { name: g, kind: g } : Object.assign({ name: g.kind }, g)))
  SKILL_DIR = (P.skills || {}).dir || ''
  HELPER_NAMES = Object.keys(HELPERS_DEF)
  // Where agents record decisions: the PR body, or the worklog in a local run (no PR, no GitHub writes).
  DECISIONS = LOCAL ? 'a "Decisions" section of the lane worklog' : 'a "Decisions" section of the PR body'
  // Requests this broker received but could not answer (every deliver attempt failed): the next take
  // puts them back (--requeue-ids) so they are served again, instead of a lane waiting on an answer
  // nobody writes.
  RETAKE = new Set()
}

// Slim agent types: each role runs as a type that lists only the tools it uses (and, for the
// mechanical roles, a cheap model and a turn cap), so no agent pays for the session's MCP tools,
// skill listing or deferred-tool list. The plugin ships them as lw-<role>; installed as a plugin they
// are namespaced, copied into a project (lw agents --install) they are not. A candidate missing from
// the session's registry is dropped once. A role with no candidate left stops the workflow: it never
// falls back to the default subagent, which carries every tool, unless the profile opts in for that
// role with agentTypes.<role> = [].
export const ROLES = ['coord', 'deliver', 'merge', 'impl', 'review', 'runner', 'scout', 'brief']
export const SATISFIED = ['merged', 'no_change']
// awaiting_owner: clean, waiting for the owner's approval (PR open); ready: clean and gated, PR open (pr-only).
export const DONE_BEFORE = ['merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'skipped', 'awaiting_owner', 'ready']
export const FINAL = ['merged', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'no_change', 'blocked', 'awaiting_owner', 'ready']
export const LANE_DIR = (slug: any) => `${RUNDIR}/lanes/${slug}`
export const BRANCH = (L: any) => L.branch || (P.branch || 'wf/{slug}').split('{slug}').join(L.slug)
export const LWT = (L: any) => `${WT}/wf-${L.slug}`
export const sq = (obj: any) => JSON.stringify(obj).replace(/'/g, '\\u0027')
export const laneCtx = (L: any) => L ? { slug: L.slug, branch: BRANCH(L), worktree: LWT(L), review_worktree: `${WT}/review-${L.slug}`, lane_dir: LANE_DIR(L.slug) } : {}
export function fill(text: any, L?: any) {
  if (!text) return ''
  const ctx = Object.assign({}, CTX, laneCtx(L))
  return String(text).replace(/\{\{(\w+)\}\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m))
}
export const block = (title: any, text: any, L: any) => (text ? `\n${title}\n${fill(text, L)}\n` : '')
// `when` matches a lane when every listed lane field (milestone, slug, labels, any field) matches its regex.
export const matches = (when: any, L: any) => Object.entries(when || {}).every(([k, re]: any) => {
  const v = L[k]
  return v !== undefined && ([] as any[]).concat(v).some(x => new RegExp(re).test(String(x)))
})
// Lane-specific text: entries whose `when` matches the lane.
export function laneText(L: any) {
  return (T.lanes || []).filter((e: any) => matches(e.when, L)).map((e: any) => fill(e.text, L)).join('\n')
}
export const laneGates = (L: any) => GATES.filter((g: any) => !g.when || matches(g.when, L) || (L.gates || []).includes(g.name)).map((g: any) => g.name)
export const needsOwner = (L: any) => laneGates(L).some((n: any) => GATES.find((g: any) => g.name === n).kind === 'owner-approval')
export const skill = (key: any) => (P.skills || {})[key]
export const skillRef = (name: any, overrides: any) => `the project skill \`${name}\` (Read ${SKILL_DIR}/${name}/SKILL.md with the Read tool and follow it${overrides ? ', with the LANE OVERRIDES below' : ''}; paths it names resolve from ${SKILL_DIR}/${name}/)`
export const commitTrailer = (model: any, L: any) => fill(((P.commitTrailers || {})[model || ''] || P.commitTrailer || ''), L)
export const issuesText = (L: any) => ([] as any[]).concat((L.issues || []).map((i: any) => '#' + i), (L.tasks || []).length ? [`${L.tasks.length} task(s)`] : []).join(', ')
export const tasksBlock = (L: any) => (L.tasks || []).length ? `\nTASKS (this lane's work items; each is part of the PR):\n${L.tasks.map((t: any, i: any) => `${i + 1}. ${t}`).join('\n')}\n` : ''
// The merge answers a reviewer can get, by how the run lands lanes.
export const ANSWERS = (L: any) => (needsOwner(L) ? ['ready'] : LOCAL ? ['merged'] : MODE === 'pr-only' ? ['ready'] : ['merged'])
  .concat(['conflict', 'ci_failed'], LOCAL ? [] : ['threads_open'], ['awaiting_owner', 'head_moved', 'merge_blocked', 'retry']).join('|')
