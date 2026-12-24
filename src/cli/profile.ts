// `lw profile`: read a project's profile, inline its @file references, fill in the defaults and
// check it; `--write` stores the result as <state>/profile.json for every later command.
import { mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { AGENT_ROLES, DEFAULT_BRANCH, GATE_KINDS, HELPER_ROLES, INTEGRATE_MODES, MAX_WAIT, NAME_RE, REPO_RE, fullmatch, normalizeGates } from '../shared/names.ts'
import type { GateSpec } from '../shared/names.ts'
import { EFFORTS, EFFORT_ROLES, EXECUTOR_MAX_MIN, LANE_EXECUTOR_FIELDS, LANE_MODEL_FIELDS } from '../shared/models.ts'
import type { Args } from './args.ts'
import { branchPatternError } from './config.ts'
import { CliError } from './errors.ts'
import { exists, resolvePath, writeAtomic } from './fsx.ts'
import { metricsCommandsError, pricingError } from './metrics-report.ts'
import { out } from './io.ts'
import { shellQuote } from './proc.ts'
import type { Ctx } from './io.ts'
import { pyIn, pyJson, pyRepr, pyStr, pyStrip, pyTruthy } from './pycompat.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (e) {
    throw new CliError(`cannot read ${path}: ${(e as Error).message}`)
  }
}

/** str.strip("\n"). */
const stripNewlines = (s: string) => s.replace(/^\n+|\n+$/g, '')

/**
 * The resolved profile and its errors. String values that start with "@" name a file relative to
 * the profile's directory (prompt fragments live in .lanewright/prompts/). Relative paths resolve
 * from the project directory: the parent of .lanewright/, else the profile's own directory.
 */
export function resolveProfile(file: string, cliPath: string, cwd: string = process.cwd()): [Obj, string[]] {
  const f = resolvePath(file, cwd)
  const dir = dirname(f)
  const proj = basename(dir) === '.lanewright' ? dirname(dir) : dir
  let raw: unknown
  try {
    raw = JSON.parse(readText(f))
  } catch (e) {
    if (e instanceof CliError) throw e
    throw new CliError(`${f} is not JSON: ${(e as Error).message}`)
  }
  if (!isObj(raw)) throw new CliError(`${f}: the profile must be a JSON object`)

  const inline = (v: unknown): unknown => {
    if (typeof v === 'string' && v.startsWith('@')) {
      const rel = v.slice(1)
      return stripNewlines(readText(isAbsolute(rel) ? rel : `${dir}/${rel}`))
    }
    if (Array.isArray(v)) return v.map(inline)
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inline(x)]))
    return v
  }
  const prof = inline(raw) as Obj
  const absp = (v: unknown): unknown => (pyTruthy(v) && typeof v === 'string' && !isAbsolute(v) ? resolvePath(v, proj) : v)
  const setdefault = <T>(k: string, d: T): unknown => {
    if (!Object.hasOwn(prof, k)) prof[k] = d
    return prof[k]
  }

  const errs: string[] = []
  if (!fullmatch(REPO_RE, prof.repo)) errs.push('repo must be owner/name of the GitHub repository')
  prof.root = absp(pyTruthy(prof.root) ? prof.root : '.')
  const root = pyStr(prof.root)
  if (!exists(join(root, '.git'))) errs.push(`root ${root} is not a git checkout`)
  prof.worktrees = pyTruthy(absp(prof.worktrees)) ? absp(prof.worktrees) : `${root}-worktrees`
  prof.state = pyTruthy(absp(prof.state)) ? absp(prof.state) : `${pyStr(prof.worktrees)}/.lanewright`
  if (pyTruthy(prof.toolsDir)) prof.toolsDir = absp(prof.toolsDir)
  const paths = setdefault('paths', {})
  if (!isObj(paths)) throw new CliError(`${f}: paths must be an object`)
  for (const [k, v] of Object.entries(paths)) {
    if (!fullmatch(NAME_RE, k) || typeof v !== 'string') errs.push(`bad paths entry ${pyRepr(k)}`)
    else paths[k] = absp(v)
  }
  const skills = setdefault('skills', {})
  if (!isObj(skills)) throw new CliError(`${f}: skills must be an object`)
  if (pyTruthy(skills.dir)) skills.dir = absp(skills.dir)
  setdefault('base', 'main')
  const branch = setdefault('branch', DEFAULT_BRANCH)
  if (!(typeof branch === 'string' && branch.includes('{slug}'))) errs.push('branch must contain {slug}')
  const w = prof.worktreeSetupWait
  if (w !== null && w !== undefined && !(typeof w === 'number' && w >= 1 && w <= 540)) {
    errs.push("worktreeSetupWait must be a number of seconds from 1 to 540 (agents' Bash calls end at 600)")
  }
  const rc = prof.recoverCommands
  if (rc !== null && rc !== undefined && !(Array.isArray(rc) && rc.every((x) => typeof x === 'string' && x.trim() !== ''))) {
    errs.push('recoverCommands must be a list of non-empty shell command strings')
  }
  const ws = prof.waitSecs
  if (ws !== null && ws !== undefined && !(typeof ws === 'number' && Number.isInteger(ws) && ws >= 1 && ws <= MAX_WAIT)) {
    errs.push(`waitSecs must be a whole number of seconds from 1 to ${MAX_WAIT} (the CLI's longest wait)`)
  }
  const cg = prof.ciGraceSecs
  if (cg !== null && cg !== undefined && !(typeof cg === 'number' && Number.isFinite(cg) && cg >= 0)) {
    errs.push('ciGraceSecs must be a number of seconds, 0 or more (0: no grace period)')
  }
  if (prof.metrics !== null && prof.metrics !== undefined && typeof prof.metrics !== 'boolean') errs.push('metrics must be true or false')
  if (prof.earlyGates !== null && prof.earlyGates !== undefined && typeof prof.earlyGates !== 'boolean') errs.push('earlyGates must be true or false')
  const pe = pricingError(prof.pricing)
  if (pe !== null) errs.push(pe)
  const me = metricsCommandsError(prof.metricsCommands)
  if (me !== null) errs.push(me)
  for (const [k, min] of [['checkpointCalls', 1], ['maxCheckpoints', 0], ['readCap', 1], ['localGateSlots', 1]] as const) {
    const v = prof[k]
    if (v !== null && v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v >= min)) {
      errs.push(`${k} must be a whole number of at least ${min}`)
    }
  }
  if (pyTruthy(prof.branchPattern)) {
    const e = branchPatternError(prof.branchPattern)
    if (e) errs.push(`branchPattern: ${e}`)
  }
  setdefault('requiredChecks', [])
  const helpers = setdefault('helpers', {})
  if (!isObj(helpers)) throw new CliError(`${f}: helpers must be an object`)
  for (const [name, h] of Object.entries(helpers)) {
    if (!fullmatch(NAME_RE, name) || name === 'merge') errs.push(`bad helper name ${pyRepr(name)}`)
    if (!isObj(h) || typeof h.describe !== 'string') errs.push(`helper ${name}: needs a describe line`)
    else if (h.role !== null && h.role !== undefined && !pyIn(h.role, HELPER_ROLES)) {
      errs.push(`helper ${name}: role must be one of ${HELPER_ROLES.join(', ')} (or name a project agentType)`)
    }
  }
  // A role's agent type: a name, a list of names, or [] (the default subagent, every tool); an
  // empty name is not a silent opt-in to every tool.
  const typeName = (t: unknown) => typeof t === 'string' && pyStrip(t) !== ''
  const at = pyTruthy(prof.agentTypes) ? prof.agentTypes : {}
  if (!isObj(at) || Object.entries(at).some(([r, t]) => !pyIn(r, AGENT_ROLES)
    || !(t === null || typeName(t) || (Array.isArray(t) && t.every(typeName))))) {
    errs.push(`agentTypes maps a role (${AGENT_ROLES.join(', ')}) to a type name, a list of them, or [] (the default subagent, every tool)`)
  }
  // The effort per role: an object of roles that have a default effort (impl and review follow the lane's).
  if (prof.efforts !== null && prof.efforts !== undefined) {
    if (!isObj(prof.efforts) || Object.entries(prof.efforts).some(([r, e]) => !pyIn(r, EFFORT_ROLES) || !pyIn(e, EFFORTS))) {
      errs.push(`efforts maps a role (${EFFORT_ROLES.join(', ')}) to an effort (${EFFORTS.join(', ')}); impl and review follow the lane's efforts (laneModels) or the session's`)
    }
  }
  const integrate = setdefault('integrate', 'squash')
  if (!pyIn(integrate, INTEGRATE_MODES)) errs.push(`integrate must be one of ${INTEGRATE_MODES.join(', ')}`)
  const ub = prof.updateBranch
  if (ub !== null && ub !== undefined && !pyIn(ub, ['always', 'required'])) errs.push('updateBranch must be one of always, required')
  let gates: GateSpec[] = []
  if (prof.gates !== null && prof.gates !== undefined) {
    try {
      gates = normalizeGates(prof.gates)
    } catch {
      errs.push('gates must be a list of gate names or {kind, ...} objects')
    }
  }
  const names = new Set<unknown>()
  for (const g of gates) {
    const name = pyRepr(g.name ?? null)
    if (!pyIn(g.kind, GATE_KINDS)) errs.push(`gate ${name}: kind must be one of ${GATE_KINDS.join(', ')}`)
    if (!fullmatch(NAME_RE, g.name) || names.has(g.name)) errs.push(`gate ${name}: needs a unique simple name`)
    names.add(g.name)
    if (g.kind === 'local' && !(typeof g.run === 'string' && pyStrip(g.run))) errs.push(`gate ${name}: a local gate needs a run command`)
    if (integrate === 'local' && (g.kind === 'ci' || g.kind === 'threads')) {
      errs.push(`gate ${name}: ${pyStr(g.kind)} gates need GitHub PRs; local mode has none`)
    }
  }
  const executors = prof.executors
  errs.push(...executorsErrors(executors))
  if (isObj(executors)) {
    // `{{paths.<name>}}` in a run template is the entry's absolute path; bare `{{name}}` is filled at run time.
    for (const [name, e] of Object.entries(executors)) {
      if (!isObj(e) || typeof e.run !== 'string') continue
      e.run = e.run.replace(/\{\{paths\.([^{}\s]+)\}\}/g, (m, k: string) => {
        if (Object.hasOwn(paths, k) && typeof paths[k] === 'string') return shellQuote(paths[k])
        errs.push(`executor ${name}: run uses {{paths.${k}}}, but paths has no ${pyRepr(k)}`)
        return m
      })
    }
  }
  if (prof.laneModels !== null && prof.laneModels !== undefined) errs.push(...laneModelsErrors(prof.laneModels, executors))
  // Unset: each run gets its mode's default (CI; none when local).
  if (prof.gates !== null && prof.gates !== undefined) prof.gates = gates
  setdefault('text', {})
  prof.cli = cliPath
  prof.profileFile = f
  return [prof, errs]
}

const EXECUTOR_FIELDS = ['describe', 'run', 'modes', 'perLane', 'timeoutMin', 'env']
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Every error of a profile's `executors`; [] when they are valid (or absent). */
export function executorsErrors(executors: unknown): string[] {
  if (executors === null || executors === undefined) return []
  if (!isObj(executors)) return ['executors must map an executor name to {describe, run, modes, perLane, timeoutMin, env}']
  const errs: string[] = []
  for (const [name, e] of Object.entries(executors)) {
    const at = `executor ${name}`
    if (!fullmatch(NAME_RE, name)) errs.push(`bad executor name ${pyRepr(name)}`)
    if (!isObj(e)) {
      errs.push(`${at}: needs {run, ...}`)
      continue
    }
    for (const k of Object.keys(e)) if (!pyIn(k, EXECUTOR_FIELDS)) errs.push(`${at}: unknown field ${pyRepr(k)}`)
    if (!(typeof e.run === 'string' && pyStrip(e.run))) errs.push(`${at}: needs a run command`)
    if (Object.hasOwn(e, 'describe') && typeof e.describe !== 'string') errs.push(`${at}: describe must be a string`)
    if (Object.hasOwn(e, 'modes')) {
      const m = e.modes
      if (!(Array.isArray(m) && m.length > 0 && m.every((x) => fullmatch(NAME_RE, x)) && new Set(m).size === m.length)) {
        errs.push(`${at}: modes must be a list of distinct simple names (a mode is filled into the command as {{mode}})`)
      }
    }
    if (Object.hasOwn(e, 'perLane') && !(typeof e.perLane === 'number' && Number.isInteger(e.perLane) && e.perLane >= 1)) {
      errs.push(`${at}: perLane must be a whole number of at least 1`)
    }
    if (Object.hasOwn(e, 'timeoutMin') && !(typeof e.timeoutMin === 'number' && e.timeoutMin > 0 && e.timeoutMin <= EXECUTOR_MAX_MIN)) {
      errs.push(`${at}: timeoutMin must be a number of minutes above 0 and at most ${EXECUTOR_MAX_MIN} (an agent's Bash call ends at 10)`)
    }
    if (Object.hasOwn(e, 'env') && !(Array.isArray(e.env) && e.env.every((x) => typeof x === 'string' && ENV_NAME_RE.test(x)))) {
      errs.push(`${at}: env must be a list of environment variable names (names only: a key never goes into the profile)`)
    }
  }
  return errs
}

/** Every error of a profile's `laneModels` rules; [] when they are valid. `executors`: the profile's, for the names a rule may use. */
export function laneModelsErrors(rules: unknown, executors: unknown = {}): string[] {
  const known = isObj(executors) ? executors : {}
  const FIELDS = [...LANE_MODEL_FIELDS, ...LANE_EXECUTOR_FIELDS]
  const shape = `laneModels must be a list of {when, ${FIELDS.join(', ')}} rules`
  if (!Array.isArray(rules)) return [shape]
  const errs: string[] = []
  rules.forEach((r, i) => {
    const at = `laneModels[${i}]`
    if (!isObj(r)) {
      errs.push(`${at}: ${shape}`)
      return
    }
    for (const k of Object.keys(r)) {
      if (k !== 'when' && k !== 'escalate' && k !== 'advisor' && !pyIn(k, FIELDS)) errs.push(`${at}: unknown field ${pyRepr(k)}`)
    }
    if (r.when !== undefined && r.when !== null) {
      if (!isObj(r.when)) errs.push(`${at}: when maps lane fields (labels, slug, milestone, ...) to regular expressions`)
      else {
        for (const [f, re] of Object.entries(r.when)) {
          let ok = typeof re === 'string'
          try {
            if (ok) new RegExp(re as string)
          } catch {
            ok = false
          }
          if (!ok) errs.push(`${at}: when.${f} must be a JavaScript regular expression`)
        }
      }
    }
    for (const k of ['implModel', 'reviewModel']) {
      if (Object.hasOwn(r, k) && !(typeof r[k] === 'string' && pyStrip(r[k] as string))) errs.push(`${at}: ${k} must be a model name or alias`)
    }
    for (const k of LANE_EXECUTOR_FIELDS) {
      if (!Object.hasOwn(r, k)) continue
      if (!(typeof r[k] === 'string' && Object.hasOwn(known, r[k] as string))) {
        errs.push(`${at}: ${k} must name an executor of the profile's executors${Object.keys(known).length ? ` (${Object.keys(known).join(', ')})` : ' (it has none)'}`)
      }
    }
    for (const k of ['implEffort', 'reviewEffort']) {
      if (Object.hasOwn(r, k) && !pyIn(r[k], EFFORTS)) errs.push(`${at}: ${k} must be ${EFFORTS.slice(0, -1).join(', ')} or ${EFFORTS[EFFORTS.length - 1]}`)
    }
    if (Object.hasOwn(r, 'escalate') && typeof r.escalate !== 'boolean') errs.push(`${at}: escalate must be true or false`)
    if (Object.hasOwn(r, 'advisor') && !(typeof r.advisor === 'string' && pyStrip(r.advisor))) errs.push(`${at}: advisor must be the text telling the lane's first implementation agent when to consult the advisor`)
    else if (Object.hasOwn(r, 'advisor') && !Object.hasOwn(r, 'implModel')) errs.push(`${at}: advisor needs implModel in the same rule (the rule that moves a lane to a weaker model carries it)`)
    if (!FIELDS.some((k) => Object.hasOwn(r, k)) && r.escalate !== true) errs.push(`${at}: sets none of ${FIELDS.join(', ')}`)
  })
  return errs
}

export async function cmdProfile(a: Args, ctx: Ctx): Promise<number> {
  const [prof, errs] = resolveProfile(a.file as string, ctx.cliPath, ctx.cwd)
  if (errs.length) {
    out(ctx, { ok: false, errors: errs })
    return 1
  }
  if (a.write) {
    const st = prof.state as string
    mkdirSync(st, { recursive: true })
    writeAtomic(join(st, 'profile.json'), pyJson(prof, 1))
  }
  out(ctx, a.quiet ? { ok: true, state: prof.state, cli: prof.cli } : prof)
  return 0
}
