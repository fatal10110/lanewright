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

/** An external tool a lane's agents call through `lw exec` (the profile's `executors`). */
export interface Executor {
  describe?: string
  /** The command template run in the lane's worktree; `{{name}}` placeholders as in the other profile texts. */
  run: string
  /** The task kinds `--mode` accepts (default write, read). */
  modes?: string[]
  /** Calls one lane may make (default: no limit). */
  perLane?: number
  /** Minutes before the call is killed (default and maximum 9). */
  timeoutMin?: number
  /** Names of the environment variables the child receives besides the base environment. */
  env?: string[]
}

/** A `laneModels` rule: the first whose `when` matches a lane sets the fields the lane leaves unset. */
export interface LaneModelRule {
  when?: { [field: string]: string }
  implModel?: string
  implEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  reviewModel?: string
  reviewEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** The profile's executor the lane's implementation agent delegates to (may stand alone, without implModel). */
  implExecutor?: string
  /** The profile's executor that gives the lane's review agent a read-only second opinion. */
  reviewExecutor?: string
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
  /** When the merge agent updates a PR branch that is behind: always (default), or only when GitHub requires it. */
  updateBranch?: 'always' | 'required'
  gates?: Gate[]
  /** Rules that pick a lane's implModel/implEffort/reviewModel/reviewEffort by `when` (docs/profile.md). */
  laneModels?: LaneModelRule[]
  /** External tools lanes call through `lw exec`, by name (docs/profile.md). */
  executors?: { [name: string]: Executor }
  paths: { [name: string]: string }
  skills: { dir?: string, [key: string]: Json | undefined }
  text: { [key: string]: Json }
  toolsDir?: string
  worktreeSetup?: string
  worktreeSetupWait?: number
  /** Shell commands `lw recover` prints for the main session to run before it starts the Workflows (docs/profile.md). */
  recoverCommands?: string[]
  /** Tool calls after which an implementation agent hands over to a fresh one (default 60). */
  checkpointCalls?: number
  /** Most lines an agent reads of one unit (default 200); it fetches several ranges in one call. */
  readCap?: number
  /** Handovers per lane (default 6); the run arg wins. */
  maxCheckpoints?: number
  /** Seconds per wait the prompts ask for (default 270, 1 to 570); the run arg wins. */
  waitSecs?: number
  /** Seconds the ci gate waits for the first check to start on a head, from the first time it saw the head (default 300; 0: none). */
  ciGraceSecs?: number
  /** Write the run event log, <state>/<run>/metrics.jsonl, from the CLI (default false). */
  metrics?: boolean
  /** Commands `lw metrics` reports on their own: a name to a regular expression tested against a command line. */
  metricsCommands?: Record<string, string>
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
