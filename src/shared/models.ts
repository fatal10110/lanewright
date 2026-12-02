// Which model and effort a lane's implementation and review agents run on. Shared by the engine (it
// starts the agents) and the CLI (`lw graph` shows the choice before the run). No model names here:
// they come from the plan, the profile's `laneModels` rules and its `models`.

/** The lane fields a `laneModels` rule can set. */
export const LANE_MODEL_FIELDS = ['implModel', 'implEffort', 'reviewModel', 'reviewEffort'] as const
/** The efforts an agent can run at. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type LaneModelField = typeof LANE_MODEL_FIELDS[number]
export type LaneModels = Record<LaneModelField, string | null>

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

/**
 * A lane's models and efforts, field by field: the lane's own field, else the FIRST `laneModels` rule
 * whose `when` matches the lane, else `models.impl` / `models.review` (models only; efforts have no
 * role default). null: the agent type's own model, or the session's effort.
 */
export function resolveLaneModels(lane: any, rules: unknown, models: any): LaneModels {
  const rule: any = (Array.isArray(rules) ? rules : []).find((r: any) => r && typeof r === 'object' && whenMatches(r.when, lane)) || {}
  const M = models || {}
  const pick = (k: LaneModelField, dflt: unknown) => (lane[k] || rule[k] || dflt || null) as string | null
  return {
    implModel: pick('implModel', M.impl),
    implEffort: pick('implEffort', null),
    reviewModel: pick('reviewModel', M.review),
    reviewEffort: pick('reviewEffort', null),
  }
}
