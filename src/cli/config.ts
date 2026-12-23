// The resolved profile of the run's project (<state>/profile.json), and the environment variables
// the CLI reads. main() loads it from --state (or LW_STATE); four commands run without one.
import { join } from 'node:path'
import { DEFAULT_BRANCH, fullRe } from '../shared/names.ts'
import { CliError } from './errors.ts'
import { readJson, resolvePath } from './fsx.ts'
import { pyFloat, pyRepr, pySorted, pyTruthy } from './pycompat.ts'

/** Commands that run without a state dir (the old Python CLI: main). */
export const NO_STATE_COMMANDS: ReadonlySet<string> = new Set(['profile', 'validate', 'pause', 'graph', 'metrics'])

export const STATE_REQUIRED = '--state (or LW_STATE) is required: the state dir that `lw profile --write` printed'

/**
 * Why `src` will not work as a branchPattern, or null. The pattern used to be a Python regex and is
 * now a JavaScript RegExp, matched against the whole branch name. Python-only syntax either fails
 * to compile or, worse, compiles to something else (`\Z` matches a "Z", `{,3}` a literal), so it
 * is refused by name.
 */
export function branchPatternError(src: unknown): string | null {
  if (typeof src !== 'string') return `must be a string, not ${pyRepr(src)}`
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (c === '\\') {
      const n = src[i + 1]
      if (n === 'A' || n === 'Z' || n === 'z') {
        return `\\${n} is Python-only; drop it (the pattern must match the whole branch anyway)`
      }
      i++
    } else if (c === '[') {
      // Skip the class: its ( { and letters are literal.
      let j = i + 1
      if (src[j] === '^') j++
      if (src[j] === ']') j++
      while (j < src.length && src[j] !== ']') j += src[j] === '\\' ? 2 : 1
      i = j
    } else if (c === '(' && src[i + 1] === '?') {
      const rest = src.slice(i + 2)
      if (rest.startsWith('P')) return '(?P...) is Python-only; write a plain group (...) instead'
      if (rest.startsWith('#')) return '(?#...) comments are Python-only'
      if (/^(?:[aiLmsux]+(?:-[imsx]*)?|-[imsx]+)[:)]/.test(rest)) return 'inline flags such as (?i) are Python-only'
    } else if (c === '{' && /^\{,\d+\}/.test(src.slice(i))) {
      return '{,n} is Python-only (JavaScript reads it as text); write {0,n}'
    }
  }
  try {
    fullRe(src)
  } catch (e) {
    return `not a JavaScript regular expression: ${(e as Error).message}`
  }
  return null
}

/** Seconds the ci gate waits for a check to start on a head when the profile sets no ciGraceSecs. */
export const DEFAULT_CI_GRACE = 300

export class Config {
  /** The state dir, resolved; runs live in state/<run>. Null: no --state (a no-state command). */
  state: string | null = null
  /** The primary checkout lane worktrees are cut from; null: no profile.json in the state dir. */
  repo: string | null = null
  ghRepo: unknown = ''
  base: unknown = 'main'
  worktrees: string | null = null
  branch: string = DEFAULT_BRANCH
  branchPattern: RegExp | null = null
  /** The pattern as written, for messages. */
  branchPatternSource: string | null = null
  requiredChecks: unknown[] = []
  worktreeSetup: unknown = ''
  /** Commands `lw recover` prints before the launches. */
  recoverCommands: string[] = []
  /** Seconds one worktree call waits for the setup (0: the default). */
  worktreeSetupWait = 0
  /** Seconds the ci gate waits for the first check to start on a head (0: no grace). */
  ciGraceSecs = DEFAULT_CI_GRACE
  /** The run event log (metrics.ts) is on. */
  metrics = false
  /** The review agent starts a lane's local gates on every head it reviews (lw gate --early). */
  earlyGates = false
  /** With earlyGates: how many lanes' local gates run at once. */
  localGateSlots = 1
  helperTypes: string[] = []
  integrate: unknown = 'squash'
  /** The profile's gates as written; null: the default for the run's mode. */
  gatesRaw: unknown = null
  /** The profile's `laneModels` rules and `models` (for `lw graph`'s per-lane models). */
  laneModels: unknown[] = []
  models: Record<string, unknown> = {}
  /** The profile's `executors` (`lw exec`), `paths` and `toolsDir` (the placeholders of an executor's run template). */
  executors: Record<string, unknown> = {}
  paths: Record<string, unknown> = {}
  toolsDir = ''

  /** The config of a state dir. A missing (or unreadable) profile.json is not an error. */
  static load(state: string): Config {
    const c = new Config()
    c.state = resolvePath(state)
    const prof = readJson(join(c.state, 'profile.json'), null)
    if (prof === null) return c
    if (typeof prof !== 'object' || Array.isArray(prof)) throw new CliError(`${join(c.state, 'profile.json')}: not a JSON object`)
    const p = prof as Record<string, unknown>
    const get = (k: string, d: unknown) => (Object.hasOwn(p, k) ? p[k] : d)
    if (typeof p.root !== 'string') throw new CliError(`${join(c.state, 'profile.json')}: no root; run \`lw profile --write\` again`)
    c.repo = p.root
    c.ghRepo = get('repo', '')
    c.base = get('base', 'main')
    c.worktrees = pyTruthy(p.worktrees) ? String(p.worktrees) : `${p.root}-worktrees`
    const branch = get('branch', DEFAULT_BRANCH)
    c.branch = typeof branch === 'string' ? branch : DEFAULT_BRANCH
    if (pyTruthy(p.branchPattern)) {
      const err = branchPatternError(p.branchPattern)
      if (err) throw new CliError(`branchPattern ${pyRepr(p.branchPattern)} in ${join(c.state, 'profile.json')}: ${err}`)
      c.branchPatternSource = p.branchPattern as string
      c.branchPattern = fullRe(c.branchPatternSource)
    }
    c.requiredChecks = Array.isArray(p.requiredChecks) ? [...p.requiredChecks] : []
    c.worktreeSetup = pyTruthy(p.worktreeSetup) ? p.worktreeSetup : ''
    c.recoverCommands = Array.isArray(p.recoverCommands) ? p.recoverCommands.filter((x): x is string => typeof x === 'string') : []
    const w = p.worktreeSetupWait
    c.worktreeSetupWait = typeof w === 'number' && w > 0 ? w : 0 // a bool is not a number here
    const g = p.ciGraceSecs
    c.ciGraceSecs = typeof g === 'number' && g >= 0 ? g : DEFAULT_CI_GRACE
    c.metrics = p.metrics === true
    c.earlyGates = p.earlyGates === true
    const slots = p.localGateSlots
    c.localGateSlots = typeof slots === 'number' && Number.isInteger(slots) && slots >= 1 ? slots : 1
    const helpers = p.helpers
    c.helperTypes = helpers && typeof helpers === 'object' && !Array.isArray(helpers) ? pySorted(Object.keys(helpers)) : []
    c.integrate = get('integrate', 'squash')
    c.gatesRaw = get('gates', null)
    if (Array.isArray(p.laneModels)) c.laneModels = [...p.laneModels]
    for (const k of ['executors', 'paths'] as const) {
      const v = p[k]
      if (v && typeof v === 'object' && !Array.isArray(v)) c[k] = { ...(v as Record<string, unknown>) }
    }
    c.toolsDir = typeof p.toolsDir === 'string' ? p.toolsDir : ''
    if (p.models && typeof p.models === 'object' && !Array.isArray(p.models)) c.models = { ...(p.models as Record<string, unknown>) }
    return c
  }

  needRepo(): string {
    if (this.repo === null) throw new CliError(`no profile.json in ${this.state}: run \`lw profile --write\` first`)
    return this.repo
  }
}

export type Env = Record<string, string | undefined>

function envSecs(env: Env, name: string, dflt: number): number {
  const raw = env[name]
  if (raw === undefined) return dflt
  const v = pyFloat(raw)
  if (v === null) throw new CliError(`${name} must be a number of seconds, got ${pyRepr(raw)}`)
  return v
}

/** LW_POLL: seconds between polls of a waiting command (default 3). */
export function pollSecs(env: Env = process.env): number {
  return envSecs(env, 'LW_POLL', 3)
}

/** LW_CI_POLL: seconds between CI polls (default 30). */
export function ciPollSecs(env: Env = process.env): number {
  return envSecs(env, 'LW_CI_POLL', 30)
}

/** LW_SETUP_TIMEOUT, else the profile's worktreeSetupWait, else 480 seconds. */
export function setupTimeoutSecs(cfg: Config, env: Env = process.env): number {
  if (env.LW_SETUP_TIMEOUT) return envSecs(env, 'LW_SETUP_TIMEOUT', 480)
  return cfg.worktreeSetupWait || 480
}

/** LW_GH: the gh command (the tests' fake gh), default `gh`. */
export function ghCommand(env: Env = process.env): string {
  return env.LW_GH ?? 'gh'
}

/** LW_STATE: the state dir when --state is not given; empty counts as unset. */
export function stateFromEnv(env: Env = process.env): string | null {
  return env.LW_STATE || null
}
