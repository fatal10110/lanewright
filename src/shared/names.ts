// Names, patterns and limits shared by the CLI and the engine: no Node APIs here.

/** Every wait of one CLI call is capped so the call fits in a 10-minute Bash tool timeout. */
export const MAX_WAIT = 570

/** Python's re.fullmatch: the whole string must match. */
export function fullRe(source: string, flags = ''): RegExp {
  return new RegExp(`^(?:${source})$`, flags)
}

export function fullmatch(re: RegExp, value: unknown): value is string {
  return typeof value === 'string' && re.test(value)
}

/** Run ids, box names, track names, helper names, gate names. */
export const NAME_RE = fullRe('[A-Za-z0-9][A-Za-z0-9_-]{0,63}')
/** Request ids. */
export const ID_RE = fullRe('[A-Za-z0-9][A-Za-z0-9._-]{0,95}')
/** Lane slugs. */
export const SLUG_RE = fullRe('[a-z0-9][a-z0-9-]{0,47}')
/** owner/name on GitHub. */
export const REPO_RE = fullRe('[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+')
/** A safe branch name for git; a profile's branchPattern can narrow it further. */
export const BRANCH_RE = fullRe('[A-Za-z0-9][A-Za-z0-9._-]{0,31}(/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,2}')

/**
 * The grant lw claim prints with a lane it claimed for a worker in an epoch. The engine starts a
 * lane only when the claim answer carries the grant for its own run, worker and epoch, so a lane name
 * the claim agent copied from elsewhere (its own --done argument) never starts a lane. The grant is
 * opaque (FNV-1a, 32 bits, over run, worker, epoch and lane): the claim agent sees every input in its
 * prompt, so a readable grant it could put together itself would be no grant. Plain arithmetic, no
 * Node APIs: the engine computes it too.
 */
export function claimGrant(run: string, lane: string, worker: string, epoch: string): string {
  return 'g' + fnv1a(`lanewright-grant\n${run}\n${worker}\n${epoch}\n${lane}`)
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// Object keys in one order, so the two sides of laneDigest hash the same text.
const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]))
    : v

/**
 * The digest lw lane-def prints with a lane's plan entry. An agent copies that line to the engine,
 * which computes the digest again: an entry that lost a label on the way would land without its gate.
 */
export function laneDigest(def: unknown): string {
  return 'd' + fnv1a(`lanewright-lane\n${JSON.stringify(sortKeys(def))}`)
}

export const INTEGRATE_MODES = ['squash', 'pr-only', 'local'] as const
export type IntegrateMode = (typeof INTEGRATE_MODES)[number]
export const GATE_KINDS = ['ci', 'threads', 'local', 'owner-approval'] as const

/** The engine's roles, each run as a slim lw-<role> agent type (a profile's agentTypes keys). */
export const AGENT_ROLES = ['coord', 'deliver', 'merge', 'impl', 'review', 'runner', 'scout', 'brief'] as const
/** The roles a profile helper may run as. */
export const HELPER_ROLES = ['scout', 'runner'] as const

/** The default lane branch template. */
export const DEFAULT_BRANCH = 'wf/{slug}'

/** A lane's branch from a template holding `{slug}` (every occurrence). */
export function laneBranch(template: string, slug: string): string {
  return template.split('{slug}').join(slug)
}

/** The lane worktree's directory name, its review worktree's, and the CLI-made gate worktree's. */
export function laneWorktreeName(slug: string): string {
  return `wf-${slug}`
}
export function reviewWorktreeName(slug: string): string {
  return `review-${slug}`
}
export function gateWorktreeName(lane: string): string {
  return `gate-${lane}`
}

export type GateSpec = { kind?: unknown, name?: unknown, [k: string]: unknown }

/**
 * The profile's gate list with names filled in; default: CI only (none in local mode).
 * Throws a TypeError for an item that is neither a string nor an object (the profile reports it).
 */
export function normalizeGates(gates: unknown, integrate: unknown = 'squash'): GateSpec[] {
  if (gates === null || gates === undefined) return integrate === 'local' ? [] : [{ name: 'ci', kind: 'ci' }]
  const items = typeof gates === 'string' ? [...gates]
    : Array.isArray(gates) ? gates
      : typeof gates === 'object' ? Object.keys(gates)
        : null
  if (items === null) throw new TypeError('gates must be iterable')
  return items.map((g) => {
    let r: GateSpec
    if (typeof g === 'string') r = { kind: g }
    else if (g !== null && typeof g === 'object' && !Array.isArray(g)) r = { ...(g as GateSpec) }
    else throw new TypeError('a gate must be a name or an object')
    if (!Object.hasOwn(r, 'name')) r.name = Object.hasOwn(r, 'kind') ? r.kind : null
    return r
  })
}

/** The built-in check every run with PRs adds to a lane's gates: would the merge close an issue outside the lane? */
export const CLOSING_GATE = 'closing-refs'

/** The notes of the retry answers the merger gives (no merge agent answer, a failed one, or a lane it could not read); lw watch reports them. */
export const MERGE_RETRY_NOTES = ['merge agent did not answer', 'merge agent failed', 'lane definition not read from the stored plan'] as const
