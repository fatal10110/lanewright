// Plans: `lw validate` (every check a plan must pass) and `lw graph` (a dependency-graph plan's
// levels, conflicts and mermaid diagram). Claims and release-worker come with the run state.
// Slugs may look numeric (`101`), so every slug-keyed table is a Map: a plain object would list
// such keys first and change which cycle or level order is reported.
import { readFileSync } from 'node:fs'
import { BRANCH_RE, INTEGRATE_MODES, NAME_RE, SLUG_RE, fullmatch, laneBranch, normalizeGates } from '../shared/names.ts'
import type { Args } from './args.ts'
import type { Config } from './config.ts'
import { CliError } from './errors.ts'
import { out } from './io.ts'
import type { Ctx } from './io.ts'
import { cmpCodePoints, pyEq, pyGet, pyIn, pyRepr, pyStr, pyStrip, pyTruthy } from './pycompat.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** An issue number: a positive int. Python counts booleans as ints, so `true` passes too. */
const isIssueNumber = (i: unknown) => i === true || (typeof i === 'number' && Number.isInteger(i) && i > 0)

/** Checks every lane gets, whatever the plan's shape: [slug or null, errors]. */
export function laneErrors(l: unknown, mode: unknown, gateNames: ReadonlySet<unknown>, cfg: Config): [string | null, string[]] {
  const errs: string[] = []
  if (!isObj(l)) return [null, [`a lane must be an object, not ${pyRepr(l)}`]]
  const s = l.slug
  if (!fullmatch(SLUG_RE, s)) return [null, [`bad slug ${pyRepr(s ?? null)} (lowercase letters, digits, '-')`]]
  const issues = pyGet(l, 'issues', [])
  const tasks = pyGet(l, 'tasks', [])
  if (!pyTruthy(issues) && !pyTruthy(tasks)) errs.push(`${s}: no issues and no tasks`)
  if (!(Array.isArray(issues) && issues.every(isIssueNumber))) errs.push(`${s}: issues must be a list of issue numbers`)
  if (!(Array.isArray(tasks) && tasks.every((t) => typeof t === 'string' && pyStrip(t)))) {
    errs.push(`${s}: tasks must be a list of task descriptions`)
  }
  for (const k of ['hot', 'touches', 'labels', 'deps', 'gates']) {
    const v = pyGet(l, k, [])
    if (!(Array.isArray(v) && v.every((x) => typeof x === 'string' && pyStrip(x)))) errs.push(`${s}: ${k} must be a list of strings`)
  }
  const touches = pyGet(l, 'touches', [])
  for (const t of Array.isArray(touches) ? touches : []) {
    if (typeof t === 'string' && (/[*?[\]{}]/.test(t) || t.split('/').includes('..') || t.startsWith('/'))) {
      errs.push(`${s}: touches ${pyRepr(t)} must be a repo-relative file or directory path (no globs, .. or leading /)`)
    }
  }
  const branch = pyGet(l, 'branch', laneBranch(cfg.branch, s))
  if (!fullmatch(BRANCH_RE, branch)) {
    errs.push(`${s}: bad branch ${pyRepr(branch)}`)
  } else if (cfg.branchPattern && !cfg.branchPattern.test(branch)) {
    errs.push(`${s}: branch ${pyRepr(branch)} does not match the profile's branchPattern ${pyRepr(cfg.branchPatternSource)}`)
  }
  if (mode === 'pr-only' && pyTruthy(pyGet(l, 'deps'))) {
    errs.push(`${s}: pr-only runs merge nothing, so lanes cannot depend on each other; use squash into an integration branch (plan "base")`)
  }
  const gates = pyGet(l, 'gates', [])
  for (const g of Array.isArray(gates) ? gates : []) {
    if (cfg.state && !gateNames.has(g)) errs.push(`${s}: unknown gate ${pyRepr(g)}`)
  }
  for (const k of ['implModel', 'reviewModel']) {
    if (Object.hasOwn(l, k) && !(typeof l[k] === 'string' && pyStrip(l[k] as string))) errs.push(`${s}: ${k} must be a model name or alias`)
  }
  for (const k of ['implEffort', 'reviewEffort']) {
    if (Object.hasOwn(l, k) && !pyIn(l[k], EFFORTS)) errs.push(`${s}: ${k} must be low, medium, high, xhigh or max`)
  }
  return [s, errs]
}

/** A plan's lanes: the graph's list, or every wave's lanes in order. */
export function planLanes(plan: Obj): unknown[] {
  if (Object.hasOwn(plan, 'lanes')) return pyTruthy(plan.lanes) ? [...(plan.lanes as unknown[])] : []
  const waves = pyTruthy(plan.waves) ? (plan.waves as unknown[]) : []
  return waves.filter(isObj).flatMap((w) => (Array.isArray(w.lanes) ? w.lanes : []))
}

/** One dependency cycle as a list of slugs (first == last), or null. */
export function findCycle(deps: ReadonlyMap<unknown, readonly unknown[]>): unknown[] | null {
  const color = new Map<unknown, number>()
  const stack: unknown[] = []
  const visit = (n: unknown): unknown[] | null => {
    color.set(n, 1)
    stack.push(n)
    for (const d of deps.get(n) ?? []) {
      if (!deps.has(d)) continue
      if (color.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d]
      if (!color.get(d)) {
        const c = visit(d)
        if (c) return c
      }
    }
    stack.pop()
    color.set(n, 2)
    return null
  }
  for (const n of deps.keys()) {
    if (!color.get(n)) {
      const c = visit(n)
      if (c) return c
    }
  }
  return null
}

/** A lane's list field with only its strings (laneErrors reports anything else). */
function strList(l: Obj, key: string): string[] {
  const v = pyGet(l, key, [])
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** The top-level shape every later check relies on. */
function planShapeErrors(plan: unknown): string[] {
  if (!isObj(plan)) return ['the plan must be a JSON object']
  return ['lanes', 'waves', 'tracks'].filter((k) => Object.hasOwn(plan, k) && !Array.isArray(plan[k])).map((k) => `plan.${k} must be a list`)
}

/** Every error of a plan, in the Python CLI's order; [] when it is valid. */
export function validate(plan: unknown, cfg: Config): string[] {
  const errs = planShapeErrors(plan)
  if (errs.length || !isObj(plan)) return errs
  const mode = pyTruthy(plan.integrate) ? plan.integrate : cfg.integrate
  const modeOk = pyIn(mode, INTEGRATE_MODES)
  if (!modeOk) errs.push(`integrate must be one of ${INTEGRATE_MODES.join(', ')}`)
  if (plan.base !== null && plan.base !== undefined && !fullmatch(BRANCH_RE, plan.base)) errs.push(`bad base ${pyRepr(plan.base)}`)
  const gates = modeOk ? normalizeGates(cfg.gatesRaw, mode) : []
  const gateNames = new Set(gates.map((g) => g.name))
  if (mode === 'local') {
    for (const g of gates) {
      if (g.kind === 'ci' || g.kind === 'threads') errs.push(`gate ${pyRepr(g.name)}: ${pyStr(g.kind)} gates need GitHub PRs; this run is local`)
    }
  }
  if (Object.hasOwn(plan, 'lanes')) {
    // A dependency graph: workers claim lanes as their deps merge (lw claim).
    if (pyTruthy(plan.waves) || pyTruthy(plan.tracks)) errs.push('a plan has either lanes (a dependency graph) or waves and tracks, not both')
    const lanes = pyTruthy(plan.lanes) ? (plan.lanes as unknown[]) : []
    if (!lanes.length) errs.push('plan.lanes is empty')
    const deps = new Map<string, string[]>()
    for (const l of lanes) {
      const [s, le] = laneErrors(l, mode, gateNames, cfg)
      errs.push(...le)
      if (s === null) continue
      if (deps.has(s)) errs.push(`duplicate slug ${s}`)
      deps.set(s, strList(l as Obj, 'deps'))
    }
    for (const [s, ds] of deps) {
      for (const d of ds) {
        if (d === s) errs.push(`${s}: depends on itself`)
        else if (!deps.has(d)) errs.push(`${s}: unknown dep ${d}`)
      }
    }
    const cyc = findCycle(deps)
    if (cyc) errs.push(`dependency cycle: ${cyc.map(pyStr).join(' -> ')}`)
    return errs
  }
  const tracks = pyTruthy(plan.tracks) ? (plan.tracks as unknown[]) : []
  if (!tracks.length) errs.push('plan.tracks is empty')
  for (const t of tracks) {
    if (!fullmatch(NAME_RE, t)) errs.push(`bad track name ${pyRepr(t)}`)
  }
  const rawWaves = pyTruthy(plan.waves) ? (plan.waves as unknown[]) : []
  rawWaves.forEach((w, wi) => {
    if (!isObj(w) || !Array.isArray(pyGet(w, 'lanes', []))) errs.push(`wave ${wi}: must be an object with a lanes list`)
  })
  // Only well-formed waves and lane objects go on: laneErrors reports the rest.
  const waves: Obj[] = rawWaves.map((w) => (isObj(w) && Array.isArray(pyGet(w, 'lanes', [])) ? w : {}))
  const wavesLanes = (w: Obj) => pyGet(w, 'lanes', []) as unknown[]
  const lanesOf = (w: Obj) => wavesLanes(w).filter(isObj)
  const where = new Map<unknown, [number, unknown]>()
  waves.forEach((w, wi) => {
    for (const l of wavesLanes(w)) {
      const [s, le] = laneErrors(l, mode, gateNames, cfg)
      if (s === null) {
        errs.push(...le.map((e) => `wave ${wi}: ${e}`))
        continue
      }
      errs.push(...le)
      const lo = l as Obj
      if (where.has(s)) errs.push(`duplicate slug ${s}`)
      where.set(s, [wi, pyGet(lo, 'track')])
      if (!pyIn(pyGet(lo, 'track'), tracks)) errs.push(`${s}: track ${pyRepr(pyGet(lo, 'track'))} not in plan.tracks`)
    }
  })
  waves.forEach((w, wi) => {
    const hotOwner = new Map<string, unknown>()
    for (const l of lanesOf(w)) {
      const s = pyGet(l, 'slug')
      const track = pyGet(l, 'track')
      for (const d of strList(l, 'deps')) {
        if (pyEq(d, s)) {
          errs.push(`${pyStr(s)}: depends on itself`)
          continue
        }
        if (!where.has(d)) {
          errs.push(`${pyStr(s)}: unknown dep ${d}`)
          continue
        }
        const [dw, dt] = where.get(d)!
        if (dw > wi) errs.push(`${pyStr(s)}: dep ${d} is in a later wave`)
        else if (dw === wi && !pyEq(dt, track)) errs.push(`${pyStr(s)}: same-wave dep ${d} is on another track (${pyStr(dt)})`)
      }
      for (const h of strList(l, 'hot')) {
        if (!hotOwner.has(h)) hotOwner.set(h, track)
        if (!pyEq(hotOwner.get(h), track)) errs.push(`wave ${wi}: hot group ${h} spans tracks ${pyStr(hotOwner.get(h))} and ${pyStr(track)}`)
      }
    }
  })
  const deps = new Map<unknown, string[]>()
  for (const w of waves) {
    for (const l of lanesOf(w)) {
      const s = pyGet(l, 'slug')
      deps.set(s, strList(l, 'deps').filter((d) => !pyEq(d, s)))
    }
  }
  const cyc = findCycle(deps)
  if (cyc) errs.push(`dependency cycle: ${cyc.map(pyStr).join(' -> ')}`)
  return errs
}

/** A repo-relative path in one spelling: no ./ segments, no doubled or edge slashes. */
export function normPath(p: string): string {
  return pyStrip(p).split('/').filter((x) => x !== '' && x !== '.').join('/')
}

/** Do two path lists overlap (one path equal to, or a directory prefix of, another)? */
export function touchOverlap(a: readonly string[], b: readonly string[]): string | null {
  for (const x of a.map(normPath)) {
    for (const y of b.map(normPath)) {
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`) || !x || !y) return `${x || '/'} ~ ${y || '/'}`
    }
  }
  return null
}

/** Why two lanes must not run at the same time (shared hot group or overlapping touches), or null. */
export function conflict(l1: Obj, l2: Obj): string | null {
  const h2 = new Set(pyGet(l2, 'hot', []) as string[])
  const hot = [...new Set(pyGet(l1, 'hot', []) as string[])].filter((h) => h2.has(h)).sort(cmpCodePoints)
  if (hot.length) return `hot ${hot.join(',')}`
  const t = touchOverlap(pyGet(l1, 'touches', []) as string[], pyGet(l2, 'touches', []) as string[])
  return t ? `touches ${t}` : null
}

/** Longest-path layers: level 0 has no deps; a lane sits one level after its deepest dep. */
export function graphLevels(lanes: readonly Obj[]): string[][] {
  const by = new Map<string, Obj>(lanes.map((l) => [l.slug as string, l]))
  const level = new Map<string, number>()
  const lv = (s: string, seen: readonly string[]): number => {
    const known = level.get(s)
    if (known !== undefined) return known
    if (seen.includes(s)) return 0
    const ds = (pyGet(by.get(s)!, 'deps', []) as string[]).filter((d) => by.has(d))
    const v = 1 + Math.max(-1, ...ds.map((d) => lv(d, [...seen, s])))
    level.set(s, v)
    return v
  }
  for (const s of by.keys()) lv(s, [])
  const res: string[][] = Array.from({ length: Math.max(-1, ...level.values()) + 1 }, () => [])
  for (const l of lanes) res[level.get(l.slug as string)!]!.push(l.slug as string)
  return res
}

/** The plan file's JSON (a missing file or bad JSON is an error, exit 1). */
function readPlan(path: string, cwd: string): unknown {
  let text: string
  try {
    text = readFileSync(path.startsWith('/') ? path : `${cwd}/${path}`, 'utf8')
  } catch (e) {
    throw new CliError(`cannot read the plan ${path}: ${(e as Error).message}`)
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new CliError(`the plan ${path} is not JSON: ${(e as Error).message}`)
  }
}

export async function cmdValidate(a: Args, ctx: Ctx): Promise<number> {
  const errs = validate(readPlan(a.plan as string, ctx.cwd), ctx.config)
  out(ctx, { ok: !errs.length, errors: errs })
  return errs.length ? 1 : 0
}

const mermaidId = (s: string) => s.replaceAll('-', '_')

export async function cmdGraph(a: Args, ctx: Ctx): Promise<number> {
  const plan = readPlan(a.plan as string, ctx.cwd)
  const errs = validate(plan, ctx.config)
  if (errs.length) {
    out(ctx, { ok: false, errors: errs })
    return 1
  }
  const lanes = planLanes(plan as Obj) as Obj[]
  const conflicts: [string, string, string][] = []
  lanes.forEach((l1, i) => {
    for (const l2 of lanes.slice(i + 1)) {
      const why = conflict(l1, l2)
      if (why) conflicts.push([l1.slug as string, l2.slug as string, why])
    }
  })
  const lines = ['graph LR']
  for (const l of lanes) {
    const issues = pyGet(l, 'issues', []) as unknown[]
    const tasks = pyGet(l, 'tasks')
    const what = [...issues.map((i) => `#${pyStr(i)}`), ...(pyTruthy(tasks) ? [`${(tasks as unknown[]).length} task(s)`] : [])].join(', ')
    lines.push(`  ${mermaidId(l.slug as string)}["${l.slug as string}<br/>${what}"]`)
  }
  for (const l of lanes) {
    for (const d of pyGet(l, 'deps', []) as string[]) lines.push(`  ${mermaidId(d)} --> ${mermaidId(l.slug as string)}`)
  }
  for (const [x, y, why] of conflicts) lines.push(`  ${mermaidId(x)} -.-|${why}| ${mermaidId(y)}`)
  out(ctx, { ok: true, levels: graphLevels(lanes), conflicts, mermaid: lines.join('\n') })
  return 0
}
