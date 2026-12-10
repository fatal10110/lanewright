// Agents: each role runs as a slim agent type, with a fallback to the next candidate type;
// the result schemas of the agents.
import type { RunContext } from './context.ts'
import { NO_ADVISOR } from './prompts/common.ts'

export const MISSING = 'lanewright: missing agent type. '
export const MISSING_TYPES = (ctx: Pick<RunContext, 'TRIED'>, role: any) => `no agent type for the ${role} role is installed in this session (tried ${ctx.TRIED[role]!.join(', ')}). ${ctx.TRIED[role]!.some((t: any) => /lw-/.test(t)) ? 'Install the lanewright plugin, or copy its agents into the project with lw agents --install' : 'Install that project agent'}, start a new session, run lw resume and relaunch. To run ${role} agents on the default subagent with every tool anyway, set agentTypes.${role} to [] in the profile.`
// A null model or effort means "not set": the agent type's own default applies.
export const clean = (opts: any) => Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== null && v !== undefined))
// Every agent call of the run goes through here: the Workflow tool allows 1000 agents per run, and
// the merge loop and the helper broker (one Workflow) share one count (ctx.AGENTS).
export function callAgent(ctx: RunContext, prompt: any, opts: any) {
  ctx.AGENTS.n++
  return ctx.rt.agent(prompt, opts)
}
// Past 90% of the limit a broker takes no new request: the merge, deliver, stop and marker agents
// of what it already holds need the rest.
export const atAgentLimit = (ctx: RunContext) => ctx.AGENTS.n >= Math.floor(ctx.AGENT_LIMIT * 0.9)
// Runs an agent as the role's first installed slim type; a type missing from the session is dropped
// from the run's candidates (ctx.AT) once.
export async function agentAs(ctx: RunContext, role: any, prompt: any, opts: any) {
  const { AT, rt } = ctx
  // The advisor is session-wide: say not to call it (the implementation prompts carry their own advisor line).
  if (role !== 'impl' && NO_ADVISOR(ctx)) prompt = `${prompt}\n${NO_ADVISOR(ctx)}`
  // The role's effort unless the call names one (impl and review have none: the lane's, else the session's).
  if (!opts.effort && ctx.EF[role]) opts = Object.assign({}, opts, { effort: ctx.EF[role] })
  while ((AT[role] || []).length) {
    const type = AT[role]![0]
    try {
      return await callAgent(ctx, prompt, clean(Object.assign({}, opts, { agentType: type })))
    } catch (e) {
      if (!/agent type .* not found/i.test(String(e))) throw e
      rt.log(`agent type ${type} is not in this session's registry; ${role} agents try the next candidate`)
      AT[role] = AT[role]!.filter((t: any) => t !== type)
    }
  }
  if (!ctx.DEFAULT_OK.has(role)) throw new Error(MISSING + MISSING_TYPES(ctx, role))
  return callAgent(ctx, prompt, clean(opts))
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
export const IMPL_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'idle_exit', 'checkpoint', 'awaiting_owner', 'ready', 'refused'] },
    pr_number: { type: 'integer' },
    closes: { type: 'array', items: { type: 'integer' } },
    summary: { type: 'string' },
    followups_filed: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'summary'],
}
export const REVIEWER_SCHEMA = {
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
export const WAIT_SCHEMA = {
  type: 'object',
  properties: {
    messages: { type: 'array', items: { type: 'object', properties: { seq: { type: 'integer' }, kind: { type: 'string' }, data: { type: 'string', description: 'the message data object, as a JSON string' } }, required: ['seq', 'kind', 'data'] } },
    timeout: { type: 'boolean' },
    stop: { type: 'boolean' },
  },
  required: ['messages', 'timeout'],
}
export const MERGE_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['merged', 'ready', 'conflict', 'ci_failed', 'threads_open', 'awaiting_owner', 'head_moved', 'merge_blocked', 'retry'] },
    answered: { type: 'boolean', description: 'true once the answer file was written' },
    merge_sha: { type: 'string' },
    notes: { type: 'string' },
  },
  required: ['status', 'answered', 'notes'],
}
export const LINES_SCHEMA = {
  type: 'object',
  properties: { passed: { type: 'boolean' }, stop: { type: 'boolean' }, lines: { type: 'array', items: { type: 'string' } } },
  required: ['lines'],
}
// The worker's finish agent: `finished` is the track finish-track printed ({"finished":"<track>"}).
// It is not required by the schema, the engine checks it: an agent that refused its commands has none.
export const FINISH_SCHEMA = {
  type: 'object',
  properties: { lines: { type: 'array', items: { type: 'string' } }, finished: { type: 'string' } },
  required: ['lines'],
}
// The other coordinator steps echo one field of what their command printed, the same way; the engine checks it.
// release: `released` is the list of lanes lw release-worker freed (an empty list is a normal answer).
export const RELEASE_SCHEMA = {
  type: 'object',
  properties: { lines: { type: 'array', items: { type: 'string' } }, released: { type: 'array', items: { type: 'string' } } },
  required: ['lines'],
}
// report: `recorded` is the value lw claim --record-only printed ({"recorded":true}).
export const REPORT_SCHEMA = {
  type: 'object',
  properties: { lines: { type: 'array', items: { type: 'string' } }, recorded: { type: 'boolean' } },
  required: ['lines'],
}
// The wave barrier: LINES_SCHEMA plus, on the last wave, `finished` from lw finish-track.
export const BARRIER_SCHEMA = {
  type: 'object',
  properties: { passed: { type: 'boolean' }, stop: { type: 'boolean' }, lines: { type: 'array', items: { type: 'string' } }, finished: { type: 'string' } },
  required: ['lines'],
}
export const CLAIM_SCHEMA = {
  type: 'object',
  properties: {
    lane: { type: 'string' }, grant: { type: 'string' }, prev_line: { type: 'string' }, retried: { type: 'boolean' },
    done: { type: 'boolean' }, wait: { type: 'boolean' }, stop: { type: 'boolean' }, drain: { type: 'boolean' }, recorded: { type: 'boolean' },
    skipped: { type: 'array', items: { type: 'string' } }, waiting_owner: { type: 'array', items: { type: 'string' } },
    waiting_on: { type: 'array', items: { type: 'string' } },
  },
}
export const WRITTEN_SCHEMA = { type: 'object', properties: { written: { type: 'boolean' } }, required: ['written'] }
export const TAKE_SCHEMA = {
  type: 'object',
  properties: {
    events: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, type: { type: 'string' }, from: { type: 'string' } }, required: ['id', 'type', 'from'] } },
    timeout: { type: 'boolean' },
    stop: { type: 'boolean' },
    helpers: { type: 'boolean' },
  },
  required: ['events', 'stop'],
}
