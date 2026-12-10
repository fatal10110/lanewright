// Which model and effort a lane's implementation and review agents run on. Shared by the engine (it
// starts the agents) and the CLI (`lw graph` shows the choice before the run). No model names here:
// they come from the plan, the profile's `laneModels` rules and its `models`.

/** The lane fields a `laneModels` rule can set. */
export const LANE_MODEL_FIELDS = ['implModel', 'implEffort', 'reviewModel', 'reviewEffort'] as const
/** The efforts an agent can run at. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
/**
 * The effort each coordination and helper agent runs at when nothing says otherwise (an omitted effort
 * inherits the session's, and a mechanical agent should not think at a high one). The profile's
 * `efforts.<role>` overrides a role; a helper's own `effort` wins over both. impl and review are
 * not here: they follow the lane's efforts (`resolveLaneModels`) or the session's. `brief` is `low`
 * until run metrics show a brief that needs `medium`.
 */
export const ROLE_EFFORTS = { coord: 'low', deliver: 'low', merge: 'low', brief: 'low', scout: 'low', runner: 'low' } as const
/** The roles `efforts` accepts (the profile field, validated by `lw profile`). */
export const EFFORT_ROLES = Object.keys(ROLE_EFFORTS) as (keyof typeof ROLE_EFFORTS)[]
/** The executor fields a `laneModels` rule can set: names of the profile's `executors` (not models). */
export const LANE_EXECUTOR_FIELDS = ['implExecutor', 'reviewExecutor'] as const
/** The modes an executor accepts when its `modes` is omitted. */
export const EXECUTOR_MODES = ['write', 'read'] as const
/** Longest `timeoutMin` of an executor, and its default: a call ends before an agent's Bash call does (600 s). */
export const EXECUTOR_MAX_MIN = 9
export type LaneModelField = typeof LANE_MODEL_FIELDS[number]
export type LaneModels = Record<LaneModelField, string | null>
/**
 * The saved statuses a retried lane escalates from: a `laneModels` rule with `escalate: true` runs
 * the implementation agent of a lane retried after one of these on the session model.
 */
export const ESCALATE_FROM: readonly string[] = ['failed', 'stalled']

/**
 * `when` matches a lane when every listed lane field (milestone, slug, labels, any field) matches its
 * regex; a list field matches when any item does. No `when` (or `{}`) matches every lane.
 */
export function whenMatches(when: unknown, lane: any): boolean {
  return Object.entries((when || {}) as Record<string, unknown>).every(([k, re]) => {
    const v = lane[k]
    return v !== undefined && ([] as unknown[]).concat(v).some(x => new RegExp(String(re)).test(String(x)))
  })
}

const firstRule = (lane: any, rules: unknown): any => (Array.isArray(rules) ? rules : []).find((r: any) => r && typeof r === 'object' && whenMatches(r.when, lane)) || {}

/**
 * The text of the FIRST matching rule's `advisor` field: the project's own instruction for when the
 * lane's first implementation agent consults the session's advisor. Null when the rule has none, and
 * for a lane `escalate` moves to the session model (a same-rank advisor is pure cost).
 */
export function laneAdvisor(lane: any, rules: unknown, retriedFrom?: string | null): string | null {
  const rule = firstRule(lane, rules)
  const text = typeof rule.advisor === 'string' ? rule.advisor.trim() : ''
  if (!text) return null
  const escalated = rule.escalate === true && !lane.implModel && ESCALATE_FROM.includes(retriedFrom || '')
  return escalated ? null : text
}

/** True when any `laneModels` rule declares an `advisor`: every agent but a matching lane's first implementation agent is then told not to call it. */
export const profileAdvisor = (rules: unknown): boolean => Array.isArray(rules) && rules.some((r: any) => r && typeof r === 'object' && typeof r.advisor === 'string' && r.advisor.trim() !== '')

/**
 * A lane's models and efforts, field by field: the lane's own field, else the FIRST `laneModels` rule
 * whose `when` matches the lane, else `models.impl` / `models.review` (models only; efforts have no
 * role default). null: the agent type's own model, or the session's effort.
 *
 * `retriedFrom`: the saved status of a lane this run retries. When it is failed or stalled and the
 * matching rule sets `escalate: true`, implModel is null (the session model) unless the lane names
 * its own; the efforts and the review model stay.
 */
export function resolveLaneModels(lane: any, rules: unknown, models: any, retriedFrom?: string | null): LaneModels {
  const rule: any = firstRule(lane, rules)
  const M = models || {}
  const pick = (k: LaneModelField, dflt: unknown) => (lane[k] || rule[k] || dflt || null) as string | null
  const escalated = rule.escalate === true && !lane.implModel && ESCALATE_FROM.includes(retriedFrom || '')
  return {
    implModel: escalated ? null : pick('implModel', M.impl),
    implEffort: pick('implEffort', null),
    reviewModel: pick('reviewModel', M.review),
    reviewEffort: pick('reviewEffort', null),
  }
}

/** The executors a lane's implementation and review agents delegate to; null: none. */
export interface LaneExecutors {
  implExecutor: string | null
  reviewExecutor: string | null
}

/**
 * A lane's executors: the FIRST `laneModels` rule whose `when` matches the lane, the same first-match
 * rule as `resolveLaneModels`. A rule that sets neither field gives none.
 */
export function laneExecutors(lane: any, rules: unknown): LaneExecutors {
  const rule: any = firstRule(lane, rules)
  const name = (k: string) => (typeof rule[k] === 'string' && rule[k] ? rule[k] : null) as string | null
  return { implExecutor: name('implExecutor'), reviewExecutor: name('reviewExecutor') }
}
