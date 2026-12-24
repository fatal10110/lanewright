// The run context: the arguments and the resolved profile, read once per run by buildContext, plus
// the run's mutable state. Nothing here is a module binding: main() builds one RunContext per
// Workflow run and passes it down, so a prompt function is a pure function of (ctx, lane, ...).
import { DEFAULT_BRANCH, INTEGRATE_MODES, MAX_WAIT, REPO_RE, SLUG_RE, AGENT_ROLES, NAME_RE, fullmatch, laneBranch, laneWorktreeName, normalizeGates, reviewWorktreeName } from '../shared/names.ts'
import { ROLE_EFFORTS, laneAdvisor, resolveLaneModels, whenMatches } from '../shared/models.ts'
import type { Baked } from '../shared/baked.ts'
import type { Runtime } from './runtime.ts'
import { sem, type Sem } from './sync.ts'

// ---------------------------------------------------------------------------
// Arguments: {run, epoch, role: 'track'|'merger'|'helper', track, plan, profile, ...}
// `profile` is the resolved project profile that `lw profile` prints. Every project-specific word
// of every prompt comes from it; this file holds only the protocol.
// ---------------------------------------------------------------------------

/** What the prompts read: the arguments and the profile, fixed for the whole run. */
export interface RunConfig {
  A: any // the arguments
  P: any // the resolved profile
  T: any // the profile's text blocks
  ROOT: string
  GH_REPO: string
  WT: string
  STATE: string
  TOOL: string
  RUN: string
  ROLE: 'track' | 'worker' | 'merger' | 'helper'
  PLAN: any
  BASE: string
  GRAPH: boolean
  /** A worker whose plan has a base fix lane (fixesBase): held lanes let it start beyond the slots. */
  BASE_FIX: boolean
  TRACKS: string[]
  TRACK: string
  RUNDIR: string
  M: Record<string, any>
  /** Effort per role (defaults, then the profile's `efforts`); impl and review have none. */
  EF: Record<string, string | undefined>
  SLOTS: number
  LANES: number
  MAX_ROUNDS: number
  REVIEW_CI_FIXES: boolean
  WAIT_SECS: number
  WAIT_CALLS: number
  TAKE_CALLS: number
  MAX_IDLE_MIN: number
  MAX_IMPL_MIN: number
  RESTARTS: number
  BRIEF: boolean
  PROBE: boolean
  MAX_CHECKPOINTS: number
  CHECKPOINT_CALLS: number
  /** Most lines one read of a range may return (profile `readCap`, default 200). */
  READ_CAP: number
  EPOCH: string
  RETRY: string[]
  HELPERS_DEF: Record<string, any>
  MODE: string
  /** Profile `updateBranch`: when the merge agent updates a PR branch that is behind. */
  UPDATE_BRANCH: string
  /** The review agent starts the lane's local gates on every head it reviews (lw gate --early). */
  EARLY_GATES: boolean
  LOCAL: boolean
  MB: string // `node <cli> --state <state>`: the start of every lw command line (lw.ts builds them)
  ALL_LANES: any[]
  LANE_BY: Record<string, any>
  BASE_REF: string
  CTX: Record<string, any>
  GATES: any[]
  SKILL_DIR: string
  HELPER_NAMES: string[]
  DECISIONS: string
  // The Workflow tool's agent limit per run (1000), scaled down by the agentLimit arg (the simulation).
  AGENT_LIMIT: number
}

/** The run's mutable state: every value that changes while the run goes on. */
export interface RunState {
  // Agent type candidates per role (a type missing from the session is dropped once), the roles that
  // may fall back to the default subagent, and every candidate tried (for the error message).
  AT: Record<string, string[]>
  DEFAULT_OK: Set<string>
  TRIED: Record<string, string[]>
  // Set once any lane of this track has seen STOP: lanes not started yet then return without starting.
  STOPPING: boolean
  // One lock per hot group: lanes that share a group run one at a time.
  hotLocks: Record<string, Sem>
  // Requests this broker received but could not answer (every deliver attempt failed): the next take
  // puts them back (--requeue-ids) so they are served again, instead of a lane waiting on an answer
  // nobody writes.
  RETAKE: Set<string>
  // Agent calls this Workflow has made (every rt.agent call, failed ones too). An object, so the helper
  // broker the merger starts (a copy of this context) counts into the same total as the merge loop.
  AGENTS: { n: number }
}

/** One Workflow run: its configuration, its mutable state and the Workflow runtime it was given. */
export interface RunContext extends RunConfig, RunState {
  rt: Runtime
}

// Slim agent types: each role runs as a type that lists only the tools it uses (and, for the
// mechanical roles, a cheap model and a turn cap), so no agent pays for the session's MCP tools,
// skill listing or deferred-tool list. The plugin ships them as lw-<role>; installed as a plugin they
// are namespaced, copied into a project (lw agents --install) they are not. A candidate missing from
// the session's registry is dropped once. A role with no candidate left stops the workflow: it never
// falls back to the default subagent, which carries every tool, unless the profile opts in for that
// role with agentTypes.<role> = [].
export const ROLES: readonly string[] = AGENT_ROLES

/** `v` when it is an integer of at least `min`, else undefined (so the next source or the default applies). */
function wholeNumber(v: unknown, min: number): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= min ? v : undefined
}

/** `v` when it is a whole number from 1 to the CLI's MAX_WAIT (570), else undefined. */
function waitSeconds(v: unknown): number | undefined {
  const n = wholeNumber(v, 1)
  return n !== undefined && n <= MAX_WAIT ? n : undefined
}

/** The run's configuration from the Workflow args; throws on arguments the run cannot use.
 *  `baked` (an `lw engine` copy) gives the plan and profile the args do not pass. */
export function buildConfig(args: any, log: Runtime['log'], baked?: Baked | null): RunConfig {
  const A = args || {}
  const P = A.profile || baked?.profile || {}
  const PLAN = A.plan || baked?.plan || {}
  const ROLE = A.role === 'broker' ? 'helper' : (A.role || (Array.isArray(PLAN.lanes) ? 'worker' : 'track'))
  // A plan is waves and tracks, or a dependency graph (`lanes` with deps) that worker workflows
  // claim lanes from (lw claim). Workers stand in for tracks in the brokers' end condition.
  const GRAPH = Array.isArray(PLAN.lanes)
  const SLOTS = A.slots || 2
  // Seconds per wait the prompts ask for (recv, take, claim, barrier, gate, answer-wait). Subagents'
  // prompt cache lives 5 minutes or 1 hour, so a wait under 300 s keeps it warm; the arg wins over the profile.
  const WAIT_SECS = waitSeconds(A.waitSecs) ?? waitSeconds(P.waitSecs) ?? 270
  // One coordination or take agent polls for about 57 minutes (6 waits of 570 s, 12 of 270 s).
  const POLLS = Math.max(1, Math.floor(3420 / WAIT_SECS))
  const c: any = {
    A, P, PLAN, ROLE, GRAPH, SLOTS, WAIT_SECS,
    T: P.text || {},
    ROOT: P.root,
    GH_REPO: P.repo,
    WT: P.worktrees,
    STATE: P.state,
    TOOL: P.cli,
    RUN: A.run,
    // A plan's base (an integration branch) wins over the profile's for its run.
    BASE: PLAN.base || P.base || 'main',
    TRACKS: GRAPH ? (A.workers || ['w1']) : (PLAN.tracks || []),
    TRACK: GRAPH ? A.worker : A.track,
    // Models per role. Nothing is hard-coded here: a role the profile (or args.models) does not name runs
    // on its agent type's own model (agents/lw-<role>.md). impl/review: a lane's implModel/reviewModel,
    // else the first profile `laneModels` rule that matches the lane, overrides them (laneModels below).
    M: Object.assign({ merge: null, coord: null, deliver: null, scout: null, runner: null, brief: null, impl: null, review: null }, P.models || {}, A.models || {}),
    // Efforts per role: ROLE_EFFORTS, then the profile's `efforts` (lw profile checks it). An effort a
    // role does not have (impl, review) is the lane's, else the session's.
    EF: Object.assign({}, ROLE_EFFORTS, P.efforts || {}),
    LANES: A.lanesPerTrack || Math.max(1, Math.floor(SLOTS / 2)),
    MAX_ROUNDS: A.maxRounds || 8,
    REVIEW_CI_FIXES: A.reviewCiFixes !== false,
    // lw-coord's turn cap (40) bounds one agent's polls: a few turns go to the output and a first drain.
    WAIT_CALLS: Math.min(A.waitCalls || POLLS, 30),
    TAKE_CALLS: Math.min(A.takeCalls || POLLS, 30),
    AGENT_LIMIT: Math.min(wholeNumber(A.agentLimit, 1) ?? 1000, 1000),
    MAX_IDLE_MIN: A.maxIdleMin || 240,
    // Before the first push the implementation agent is working, not idle: it gets its own budget.
    MAX_IMPL_MIN: A.maxImplMin || 720,
    RESTARTS: A.restarts === undefined ? 2 : A.restarts,
    // A lane brief (a cheap scout gathers the lane's issues, references, code anchors and commands)
    // before the implementation agent starts, so the expensive agent does not explore with dozens of lookups.
    BRIEF: A.brief !== false,
    // Probe the agent types before any work (see preflight): the run skill passes false to every
    // workflow of a launch but one, and on a relaunch in the same session.
    PROBE: A.probe !== false,
    // An implementation agent returns "checkpoint" to hand over to a fresh agent with an empty context;
    // checkpoints are not failures and do not use the restart budget.
    // The arg wins over the profile; a value that is not a whole number in range falls back.
    MAX_CHECKPOINTS: wholeNumber(A.maxCheckpoints, 0) ?? wholeNumber(P.maxCheckpoints, 0) ?? 6,
    // The engine cannot see an agent's tokens: an implementation agent hands over after about this
    // many tool calls (the proxy for a context threshold, docs/profile.md).
    CHECKPOINT_CALLS: wholeNumber(A.checkpointCalls, 1) ?? wholeNumber(P.checkpointCalls, 1) ?? 60,
    // Most lines of one read: a whole unit up to this, several ranges per call (docs/profile.md).
    READ_CAP: wholeNumber(P.readCap, 1) ?? 200,
    EPOCH: String(A.epoch || '1'),
    RETRY: A.retry || [],
    HELPERS_DEF: P.helpers || {},
    // How a clean lane lands: squash (merge the PR), pr-only (leave it open, reviewed and gated: status
    // ready), local (no remote: squash the lane branch into the local base with lw local-merge).
    MODE: PLAN.integrate || P.integrate || 'squash',
    UPDATE_BRANCH: P.updateBranch || 'always',
    EARLY_GATES: P.earlyGates === true,
  }
  c.RUNDIR = c.STATE + '/' + c.RUN
  c.LOCAL = c.MODE === 'local'
  const { ROOT, WT, STATE, TOOL, RUN, GH_REPO, MODE, TRACKS, TRACK, EPOCH, LANES } = c

  if (!RUN) throw new Error('args.run is required')
  if (baked && !A.plan && String(RUN) !== baked.run) throw new Error(`this engine copy holds the plan of run ${baked.run}, not of ${RUN}: write one for this run with lw engine, or pass args.plan`)
  if (!ROOT || !String(ROOT).startsWith('/') || !WT || !STATE || !TOOL) throw new Error('args.profile must be the resolved profile that `lw profile` prints (root, worktrees, state and cli are missing)')
  if (/\.py$/.test(String(TOOL))) throw new Error(`profile.cli ${TOOL} is the Python CLI, which this engine no longer runs: rerun \`lw profile --write\` with the updated plugin (node <plugin>/cli/lw.mjs profile --write) and pass the profile it prints`)
  if (!fullmatch(REPO_RE, GH_REPO || '')) throw new Error('profile.repo must be owner/name')
  if (!(INTEGRATE_MODES as readonly string[]).includes(MODE)) throw new Error('integrate must be squash, pr-only or local')
  if (!['track', 'worker', 'merger', 'helper'].includes(ROLE)) throw new Error('args.role must be track, worker, merger or helper')
  if (ROLE === 'track' && GRAPH) throw new Error('this plan is a dependency graph (lanes): launch workers (role worker), not tracks')
  if (ROLE === 'worker' && !GRAPH) throw new Error('role worker needs a dependency-graph plan (lanes); this plan has waves: launch tracks')
  if (ROLE === 'track' && !TRACKS.includes(TRACK)) throw new Error(`args.track ${TRACK} is not in plan.tracks ${TRACKS.join(',')}`)
  if (GRAPH && ['merger', 'helper'].includes(ROLE) && !Array.isArray(A.workers)) throw new Error('a dependency-graph run needs args.workers (every worker\'s name) for the merger and the helper too: they end when every worker has finished')
  if (ROLE === 'worker' && !TRACKS.includes(TRACK)) throw new Error(`args.worker ${TRACK} is not in args.workers ${TRACKS.join(',')}`)
  for (const L of GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap((w: any) => w.lanes || [])) {
    if (!fullmatch(SLUG_RE, L.slug || '')) throw new Error(`bad lane slug ${JSON.stringify(L.slug)}: run lw validate on the plan`)
  }
  if (!fullmatch(NAME_RE, String(RUN)) || !fullmatch(NAME_RE, EPOCH)) throw new Error('args.run and args.epoch must be simple names')
  if (LANES * 2 > SLOTS) log(`warning: ${LANES} lanes need ${LANES * 2} agent slots but slots=${SLOTS}; lanes will stall on the concurrency cap`)

  c.MB = `node ${TOOL} --state ${STATE}`
  c.BASE_FIX = ROLE === 'worker' && PLAN.lanes.some((l: any) => l.fixesBase === true)
  c.ALL_LANES = GRAPH ? PLAN.lanes : (PLAN.waves || []).flatMap((w: any) => w.lanes || [])
  c.LANE_BY = Object.fromEntries(c.ALL_LANES.map((l: any) => [l.slug, l]))
  // What lanes branch from and compare against: the remote base, or in local mode the local branch.
  c.BASE_REF = c.LOCAL ? c.BASE : `origin/${c.BASE}`
  // Profile text: {{name}} placeholders are filled from the run (and, in lane prompts, the lane).
  c.CTX = { ...(P.paths || {}), root: ROOT, repo: GH_REPO, base: c.BASE, worktrees: WT, state: STATE, run: RUN, rundir: c.RUNDIR, lw: c.MB, tools: P.toolsDir || '' }
  // Gates: what must pass on a head before the lane lands. A gate applies to a lane when it has no
  // `when`, its `when` matches, or the lane lists it in its own `gates`.
  c.GATES = normalizeGates(P.gates || null, MODE)
  c.SKILL_DIR = (P.skills || {}).dir || ''
  c.HELPER_NAMES = Object.keys(c.HELPERS_DEF)
  // Where agents record decisions: the PR body, or the worklog in a local run (no PR, no GitHub writes).
  c.DECISIONS = c.LOCAL ? 'a "Decisions" section of the lane worklog' : 'a "Decisions" section of the PR body'
  return c as RunConfig
}

/** The run's starting state for a configuration. */
export function initialState(cfg: RunConfig): RunState {
  const { P, A } = cfg
  const AT: Record<string, string[]> = Object.fromEntries(ROLES.map(r => [r, ['lanewright:lw-' + r, 'lw-' + r]]))
  const DEFAULT_OK = new Set<string>()
  for (const [r, t] of Object.entries(Object.assign({}, P.agentTypes || {}, A.agentTypes || {}))) {
    AT[r] = t ? ([] as any[]).concat(t) : []
    if (!AT[r].length) DEFAULT_OK.add(r)
  }
  const TRIED = Object.fromEntries(Object.entries(AT).map(([r, t]) => [r, t.slice()]))
  const hotLocks: Record<string, Sem> = {}
  for (const L of cfg.ALL_LANES) for (const h of (L.hot || [])) if (!hotLocks[h]) hotLocks[h] = sem(1)
  return { AT, DEFAULT_OK, TRIED, STOPPING: false, hotLocks, RETAKE: new Set(), AGENTS: { n: 0 } }
}

/** args + profile -> RunContext, with the Workflow runtime the script was given. */
export function buildContext(args: any, rt: Runtime, baked?: Baked | null): RunContext {
  const cfg = buildConfig(args, rt.log, baked)
  return Object.assign(cfg, initialState(cfg), { rt })
}

// ---------------------------------------------------------------------------
// Pure helpers of the configuration
// ---------------------------------------------------------------------------
export const LANE_DIR = (c: RunConfig, slug: any) => `${c.RUNDIR}/lanes/${slug}`
// A role's own directory for temporary files, so agents at work at once never pick the same file.
// The CLI creates it (lw worktree, lw take) and removes it with the lane's worktrees (src/cli/io.ts).
export const SCRATCH_DIR = (c: RunConfig, slug: any, name: string) => `${LANE_DIR(c, slug)}/scratch/${name}`
export const BRANCH = (c: RunConfig, L: any) => L.branch || laneBranch(c.P.branch || DEFAULT_BRANCH, L.slug)
export const LWT = (c: RunConfig, L: any) => `${c.WT}/${laneWorktreeName(L.slug)}`
export const sq = (obj: any) => JSON.stringify(obj).replace(/'/g, '\\u0027')
export const laneCtx = (c: RunConfig, L: any) => L ? { slug: L.slug, branch: BRANCH(c, L), worktree: LWT(c, L), review_worktree: `${c.WT}/${reviewWorktreeName(L.slug)}`, lane_dir: LANE_DIR(c, L.slug) } : {}
export function fill(c: RunConfig, text: any, L?: any) {
  if (!text) return ''
  const ctx: any = Object.assign({}, c.CTX, laneCtx(c, L))
  return String(text).replace(/\{\{(\w+)\}\}/g, (m, k) => (k in ctx ? String(ctx[k]) : m))
}
// `when` matches a lane when every listed lane field (milestone, slug, labels, any field) matches its regex.
export const matches = whenMatches
// A lane's implModel/implEffort/reviewModel/reviewEffort: the lane's own, else the first matching
// `laneModels` rule's, else models.impl/models.review; null leaves it to the agent type (or the session).
// L.retriedFrom (set by the engine on its copy of a retried lane): the status the lane ended with
// before, so a rule with `escalate: true` moves a lane retried after failed/stalled to the session model.
export const laneModels = (c: RunConfig, L: any) => resolveLaneModels(L, c.P.laneModels, c.M, L.retriedFrom)
// The advisor text of a lane's `laneModels` rule (null: none, or the lane runs on the session model after an escalation).
export const advisorText = (c: RunConfig, L: any) => laneAdvisor(L, c.P.laneModels, L.retriedFrom)
// Lane-specific text: entries whose `when` matches the lane.
export function laneText(c: RunConfig, L: any) {
  return (c.T.lanes || []).filter((e: any) => matches(e.when, L)).map((e: any) => fill(c, e.text, L)).join('\n')
}
export const laneGates = (c: RunConfig, L: any) => c.GATES.filter((g: any) => !g.when || matches(g.when, L) || (L.gates || []).includes(g.name)).map((g: any) => g.name)
export const localGates = (c: RunConfig, L: any) => laneGates(c, L).filter((n: any) => c.GATES.find((g: any) => g.name === n).kind === 'local')
export const needsOwner = (c: RunConfig, L: any) => laneGates(c, L).some((n: any) => c.GATES.find((g: any) => g.name === n).kind === 'owner-approval')
export const skill = (c: RunConfig, key: any) => (c.P.skills || {})[key]
export const skillRef = (c: RunConfig, name: any, overrides: any) => `the project skill \`${name}\` (Read ${c.SKILL_DIR}/${name}/SKILL.md with the Read tool and follow it${overrides ? ', with the LANE OVERRIDES below' : ''}; paths it names resolve from ${c.SKILL_DIR}/${name}/)`
// Once per prompt that hands the agent project skills: skills are written for ordinary sessions, whose
// MCP tools no lane agent has (agents/ lists only the tools each step uses).
export const SKILL_MCP = `Project skills may name MCP tools, and you have none: do a step that names one (\`mcp__<server>__<tool>\`) with the matching CLI instead, \`gh api\` (REST) for GitHub.`
export const commitTrailer = (c: RunConfig, model: any, L: any) => fill(c, ((c.P.commitTrailers || {})[model || ''] || c.P.commitTrailer || ''), L)
// A lane's work items, its issue numbers labeled as issues: a merge agent once took the bare "#<issue>"
// for the PR number (#133). prNumberNote says what the <pr> placeholder of a prompt is.
export const issuesText = (L: any) => {
  const issues = (L.issues || []).map((i: any) => '#' + i)
  // ' plus ' (not a comma) keeps the task count out of the issue list.
  return ([] as any[]).concat(issues.length ? [`issue${issues.length > 1 ? 's' : ''} ${issues.join(', ')}`] : [], (L.tasks || []).length ? [`${L.tasks.length} task(s)`] : []).join(' plus ')
}
export const prNumberNote = (L: any) => {
  const n = (L.issues || []).length
  return `<pr> is the PR number${n ? `, never ${n > 1 ? "one of the lane's issue numbers" : "the lane's issue number"}` : ''}`
}
export const tasksBlock = (L: any) => (L.tasks || []).length ? `\nTASKS (this lane's work items; each is part of the PR):\n${L.tasks.map((t: any, i: any) => `${i + 1}. ${t}`).join('\n')}\n` : ''
// The merge answers a reviewer can get, by how the run lands lanes.
export const ANSWERS = (c: RunConfig, L: any) => (c.LOCAL ? (needsOwner(c, L) ? ['ready'] : ['merged']) : needsOwner(c, L) || c.MODE === 'pr-only' ? ['ready', 'merged'] : ['merged'])
  .concat(['conflict', 'ci_failed'], c.LOCAL ? [] : ['threads_open'], ['awaiting_owner', 'head_moved', 'merge_blocked', 'retry']).join('|')
