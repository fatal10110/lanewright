// Shapes shared by the CLI and the engine. Values read from JSON files stay `unknown` until checked:
// these types describe what validation guarantees, not what a file may hold.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

export interface Gate {
  name: string
  kind: 'ci' | 'threads' | 'local' | 'owner-approval'
  run?: string
  [key: string]: unknown
}

export interface Helper {
  describe: string
  role?: string
  perLane?: number
  [key: string]: unknown
}

/** A `laneModels` rule: the first whose `when` matches a lane sets the fields the lane leaves unset. */
export interface LaneModelRule {
  when?: { [field: string]: string }
  implModel?: string
  implEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  reviewModel?: string
  reviewEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** A lane retried after a failed or stalled run runs its implementation agent on the session model. */
  escalate?: boolean
}

/** A resolved profile, as `lw profile --write` stores it in <state>/profile.json. */
export interface Profile {
  repo: string
  root: string
  worktrees: string
  state: string
  base: string
  branch: string
  branchPattern?: string
  requiredChecks: string[]
  helpers: { [name: string]: Helper }
  integrate: 'squash' | 'pr-only' | 'local'
  gates?: Gate[]
  /** Rules that pick a lane's implModel/implEffort/reviewModel/reviewEffort by `when` (docs/profile.md). */
  laneModels?: LaneModelRule[]
  paths: { [name: string]: string }
  skills: { dir?: string, [key: string]: Json | undefined }
  text: { [key: string]: Json }
  toolsDir?: string
  worktreeSetup?: string
  worktreeSetupWait?: number
  /** Tool calls after which an implementation agent hands over to a fresh one (default 60). */
  checkpointCalls?: number
  /** Handovers per lane (default 6); the run arg wins. */
  maxCheckpoints?: number
  /** Seconds per wait the prompts ask for (default 270, 1 to 570); the run arg wins. */
  waitSecs?: number
  /** Seconds the ci gate waits for the first check to start on a head, from the first time it saw the head (default 300; 0: none). */
  ciGraceSecs?: number
  /** Write the run event log, <state>/<run>/metrics.jsonl, from the CLI (default false). */
  metrics?: boolean
  cli: string
  profileFile: string
  [key: string]: unknown
}

export interface Lane {
  slug: string
  issues?: number[]
  tasks?: string[]
  deps?: string[]
  hot?: string[]
  touches?: string[]
  labels?: string[]
  gates?: string[]
  branch?: string
  track?: string
  implModel?: string
  reviewModel?: string
  implEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  reviewEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  [key: string]: unknown
}

export interface Wave {
  lanes: Lane[]
  [key: string]: unknown
}

/** A plan: either a dependency graph (`lanes`) or waves on tracks. */
export interface Plan {
  lanes?: Lane[]
  waves?: Wave[]
  tracks?: string[]
  integrate?: 'squash' | 'pr-only' | 'local'
  base?: string
  [key: string]: unknown
}
