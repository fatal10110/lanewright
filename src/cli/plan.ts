// Plans: `lw validate` (every check a plan must pass), `lw graph` (a dependency-graph plan's
// levels, conflicts and mermaid diagram), and the claims of a dependency-graph run (`lw claim`,
// `lw release-worker`).
// Slugs may look numeric (`101`), so every slug-keyed table is a Map: a plain object would list
// such keys first and change which cycle or level order is reported.
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DEAD, FINISHED, SATISFIED, TERMINAL_STATUSES, WAITING } from '../shared/status.ts'
import { EFFORTS, laneExecutors, resolveLaneModels } from '../shared/models.ts'
import { BRANCH_RE, INTEGRATE_MODES, NAME_RE, SLUG_RE, claimGrant, fullmatch, laneBranch, laneDigest, normalizeGates } from '../shared/names.ts'
import { refuseNewWork } from './adopt.ts'
import type { Args } from './args.ts'
import { readBaseRed, refreshBaseRed } from './basered.ts'
import type { BaseRed } from './basered.ts'
import type { Config } from './config.ts'
import { CliError } from './errors.ts'
import { exists, listSorted, readJson, writeAtomic } from './fsx.ts'
import { check, laneDir, out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, setKeys, statusLine, unclaimed, updateState } from './mailbox.ts'
import { LockBudget, nowRounded, nowSecs, poll, waitSecs } from './wait.ts'
import { cmpCodePoints, pyEq, pyGet, pyIn, pyJson, pyRepr, pyStr, pyStrip, pyTruthy } from './pycompat.ts'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)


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
  for (const k of ['fixesBase', 'brief', 'urgent']) {
    if (Object.hasOwn(l, k) && typeof l[k] !== 'boolean') errs.push(`${s}: ${k} must be true or false`)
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

/**
 * A plan lane as the claim sees it: its declared touches joined with the paths its state recorded
 * as changed (`touched`, from lw touched), so a lane that strayed outside its touches still holds
 * what it changed.
 */
export function withTouched(l: Obj, st: Obj): Obj {
  const touched = Array.isArray(st.touched) ? (st.touched as string[]) : []
  return touched.length ? { ...l, touches: [...(pyGet(l, 'touches', []) as string[]), ...touched] } : l
}

/**
 * A lane state as a command prints it: `touched` (the changed paths, saved whole in state.json and
 * printed whole by a plain lw state) becomes its count, followed by `outside_touches` when some of
 * them lie outside the lane's declared touches, so a lane with hundreds of changed paths prints a
 * bounded state. `l` is the lane's plan entry (none: no outside).
 */
export function boundTouched(l: Obj | undefined, st: Obj): Obj {
  if (!Array.isArray(st.touched)) return st
  const outside = l ? outsideTouches(l, st) : []
  return { ...st, touched: st.touched.length, ...(outside.length ? { outside_touches: outside } : {}) }
}

/** The paths of a lane's recorded `touched` that lie outside its declared touches (none when it declares none). */
export function outsideTouches(l: Obj, st: Obj): string[] {
  const declared = (pyGet(l, 'touches', []) as string[]).map(normPath)
  if (!declared.length) return [] // a lane without declared touches has no outside
  const touched = Array.isArray(st.touched) ? (st.touched as string[]) : []
  return touched.filter((p) => {
    const x = normPath(p)
    return !declared.some((y) => !y || x === y || x.startsWith(`${y}/`))
  })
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
export function readPlan(path: string, cwd: string): unknown {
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
  // What each lane's agents run on: the lane's own fields, else the profile's first matching
  // laneModels rule, else its models.impl/models.review; null: the agent type's model (or the session effort).
  const models = Object.fromEntries(lanes.map((l) => [l.slug as string, resolveLaneModels(l, ctx.config.laneModels, ctx.config.models)]))
  // The executors the profile's rules give each lane; none anywhere: no key, no label text.
  const executors = Object.fromEntries(lanes.map((l) => [l.slug as string, laneExecutors(l, ctx.config.laneModels)]))
  const anyExecutor = Object.values(executors).some((e) => e.implExecutor || e.reviewExecutor)
  const lines = ['graph LR']
  for (const l of lanes) {
    const issues = pyGet(l, 'issues', []) as unknown[]
    const tasks = pyGet(l, 'tasks')
    const what = [...issues.map((i) => `#${pyStr(i)}`), ...(pyTruthy(tasks) ? [`${(tasks as unknown[]).length} task(s)`] : [])].join(', ')
    const m = models[l.slug as string]
    // The models line only when the plan or the profile chose one (unset: the agent type's model).
    const run = Object.values(m).some(Boolean) ? `<br/>impl ${m.implModel || 'default'}${m.implEffort ? ' ' + m.implEffort : ''}, review ${m.reviewModel || 'default'}${m.reviewEffort ? ' ' + m.reviewEffort : ''}` : ''
    const x = executors[l.slug as string]!
    const exec = x.implExecutor || x.reviewExecutor ? `<br/>exec impl ${x.implExecutor || 'none'}, review ${x.reviewExecutor || 'none'}` : ''
    lines.push(`  ${mermaidId(l.slug as string)}["${l.slug as string}<br/>${what}${run}${exec}"]`)
  }
  for (const l of lanes) {
    for (const d of pyGet(l, 'deps', []) as string[]) lines.push(`  ${mermaidId(d)} --> ${mermaidId(l.slug as string)}`)
  }
  for (const [x, y, why] of conflicts) lines.push(`  ${mermaidId(x)} -.-|${why}| ${mermaidId(y)}`)
  out(ctx, { ok: true, levels: graphLevels(lanes), conflicts, models, ...(anyExecutor ? { executors } : {}), mermaid: lines.join('\n') })
  return 0
}

// ---- claims (dependency-graph runs) ---------------------------------------
// A worker claims the next ready lane under the run's `.claim` lock; claims and statuses are
// written to lane states (`.state`, nested inside `.claim`). The `.claim` acquisitions of one call
// are sequential: record the done lanes once, then one per pass of the wait loop, released before
// each sleep.

/** The run's plan.json, or {} (the old Python CLI: run_plan). */
export function runPlan(ctx: Ctx, run: unknown): Obj {
  return pyTruthy(run) ? asObj(readJson(join(runDir(ctx, run), 'plan.json'), {})) : {}
}

/** Where lw plan add records the lanes it added to the run's plan. */
export const addedFile = (ctx: Ctx, run: unknown): string => join(runDir(ctx, run), 'added.json')

/** The lanes lw plan add added to the run, in the order they were added. */
export function addedLanes(ctx: Ctx, run: unknown): string[] {
  const lanes = asObj(readJson(addedFile(ctx, run), {})).lanes
  return Array.isArray(lanes) ? lanes.map(String) : []
}

/** Every lane directory's state ({} when it has none), in slug order. */
function laneStates(ctx: Ctx, run: unknown): Map<string, Obj> {
  const lanes = join(runDir(ctx, run), 'lanes')
  const res = new Map<string, Obj>()
  for (const name of listSorted(lanes)) {
    let dir = false
    try {
      dir = statSync(join(lanes, name)).isDirectory()
    } catch {
      dir = false
    }
    if (dir) res.set(name, asObj(readJson(join(lanes, name, 'state.json'), {})))
  }
  return res
}

/** A lane of another run that a claim respects; `name` is `<run>/<slug>`, `span` its plan entry with its touched paths. */
interface Foreign { name: string, span: Obj, running: boolean, waitsForBase: boolean }

/**
 * The lanes of the other runs in this state directory that hold files now (#168): the running ones
 * and those with an unlanded PR or head, of every run that has a running lane and no STOP. A run
 * with nothing running holds nothing, so an ended or abandoned run never blocks a later one. Reads
 * only.
 */
export function otherRunLanes(ctx: Ctx, run: unknown): Foreign[] {
  const root = dirname(runDir(ctx, run))
  const res: Foreign[] = []
  for (const other of listSorted(root)) {
    if (other === run || !fullmatch(NAME_RE, other)) continue
    if (!exists(join(root, other, 'plan.json')) || exists(join(root, other, 'STOP'))) continue
    const lanes = planLanes(runPlan(ctx, other)).filter(isObj).filter((l) => fullmatch(SLUG_RE, l.slug))
    const states = laneStates(ctx, other)
    const waitingForBase = readBaseRed(ctx, other)?.waiting ?? []
    const held: Foreign[] = []
    for (const l of lanes) {
      const slug = l.slug as string
      const st = states.get(slug) ?? {}
      const status = pyTruthy(st.status) ? st.status as string : ''
      // Any epoch: the other run's epochs say nothing about this one's.
      const running = pyTruthy(st.claim) && !pyTruthy(asObj(st.claim).done) && !FINISHED.has(status)
      if (!running && (SATISFIED.has(status) || !(pyTruthy(st.pr) || pyTruthy(st.head)))) continue
      held.push({ name: `${other}/${slug}`, span: withTouched(l, st), running, waitsForBase: waitingForBase.includes(slug) })
    }
    if (held.some((h) => h.running)) res.push(...held)
  }
  return res
}

/** The saved status of the lane a `waits_on` names: a slug of this run, or `<run>/<slug>` of another. */
export function blockerStatus(ctx: Ctx, run: unknown, stateOf: ReadonlyMap<string, Obj>, blocker: string): string {
  const [other, slug] = blocker.split('/')
  const st = slug === undefined
    ? stateOf.get(blocker)
    : asObj(readJson(join(dirname(runDir(ctx, run)), check(other, NAME_RE, 'run id'), 'lanes', check(slug, SLUG_RE, 'lane slug'), 'state.json'), {}))
  return st?.status as string
}

/** What lw release-worker saw when a worker (re)started. */
export function launchedFile(ctx: Ctx, run: unknown, epoch: unknown, worker: unknown): string {
  return join(runDir(ctx, run), 'launched', check(epoch, NAME_RE, 'epoch'), `${check(worker, NAME_RE, 'worker')}.json`)
}

/** `lw lane-def`: a lane's entry in the run's stored plan, with the digest the engine checks it by. */
export async function cmdLaneDef(a: Args, ctx: Ctx): Promise<void> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const def = planLanes(runPlan(ctx, a.run)).filter(isObj).find((l) => l.slug === slug)
  if (!def) throw new CliError(`${runDir(ctx, a.run)}/plan.json has no lane ${slug}`)
  out(ctx, { def, digest: laneDigest(def) })
}

/** A worker (re)starts: the lanes its earlier instance claimed in this epoch become claimable. */
export async function cmdReleaseWorker(a: Args, ctx: Ctx): Promise<void> {
  check(a.worker, NAME_RE, 'worker')
  refuseNewWork(ctx, a.run)
  const budget = new LockBudget()
  const freed: string[] = []
  // A relaunch with the same epoch is a new instance of the worker: its own finished marker (left by
  // the earlier instance) must not make the barrier or a status read it as finished (#148).
  rmSync(join(runDir(ctx, a.run), 'tracks', check(a.epoch, NAME_RE, 'epoch'), `${a.worker}.finished`), { force: true })
  // Whether this instance of the worker was launched with a base fix lane, which its review prompts
  // then know how to hear about (tellHeld): the plan can gain one later.
  const plan = runPlan(ctx, a.run)
  if (Object.hasOwn(plan, 'lanes')) {
    const file = launchedFile(ctx, a.run, a.epoch, a.worker)
    mkdirSync(dirname(file), { recursive: true })
    // started: which launch is the latest (lw plan add); an epoch name says nothing about that.
    writeAtomic(file, pyJson({ base_fix: planLanes(plan).filter(isObj).some((l) => l.fixesBase === true), started: nowSecs() }))
  }
  await budget.with(join(runDir(ctx, a.run), '.claim.lock'), async () => {
    for (const [slug, st] of laneStates(ctx, a.run)) {
      const c = asObj(st.claim)
      if (pyEq(c.worker, a.worker) && pyEq(c.epoch, a.epoch) && !pyTruthy(c.done)) {
        await updateState(ctx, a.run, slug, { claim: null }, budget)
        freed.push(slug)
      }
    }
  })
  out(ctx, { released: freed })
}

const RECORDABLE: ReadonlySet<string> = new Set([...TERMINAL_STATUSES, ...WAITING])

/**
 * Record the lanes a worker finished (--done slug=status,...). Its claim stays, marked done: a
 * lane is worked at most once per epoch.
 */
async function recordDone(a: Args, ctx: Ctx, budget: LockBudget): Promise<void> {
  for (const item of String(a.done ?? '').split(',').filter((x) => x)) {
    const i = item.indexOf('=')
    const [slug, status] = i < 0 ? [item, ''] : [item.slice(0, i), item.slice(i + 1)]
    check(slug, SLUG_RE, 'lane slug')
    if (!RECORDABLE.has(status)) continue
    const st = asObj(readJson(join(laneDir(ctx, a.run, slug), 'state.json'), {}))
    const claim = pyTruthy(st.claim) ? { ...asObj(st.claim) } : { worker: a.worker, epoch: a.epoch }
    const changes: Obj = { claim: setKeys(claim, { done: true }) }
    if (!FINISHED.has(st.status as string)) changes.status = status
    await updateState(ctx, a.run, slug, changes, budget)
  }
}

function claimAnswer(a: Args, s: string, l: Obj | undefined, prev: Obj, retried: boolean, extra: Obj): Obj {
  // prev_line keeps the saved status, also of a retried lane: the engine resumes a retried lane as
  // active itself, and a laneModels rule with escalate reads the status it was retried from.
  // grant: the engine starts the lane only with the grant for its own worker and epoch.
  return { lane: s, grant: claimGrant(String(a.run), s, String(a.worker), String(a.epoch)), prev: boundTouched(l, prev), prev_line: pyTruthy(prev) ? statusLine(s, prev) : '', retried, skipped: [], ...extra }
}

/**
 * One pass over the graph under the claim lock: skip lanes whose deps can never land, and claim
 * the first lane that is ready. Returns the answer, or null to wait.
 */
async function claimOnce(a: Args, ctx: Ctx, plan: Obj, retry: ReadonlySet<string>, holding: ReadonlySet<string>,
  budget: LockBudget, red: BaseRed | null): Promise<Obj | null> {
  const lanes = planLanes(plan).map(asObj)
  const by = new Map<string, Obj>()
  for (const l of lanes) by.set(l.slug as string, l)
  const states = laneStates(ctx, a.run)
  const state = (s: string) => states.get(s) ?? {}
  const status = (s: string): string => (pyTruthy(state(s).status) ? state(s).status as string : '')
  const claim = (s: string) => asObj(state(s).claim)
  const worked = (s: string) => pyEq(claim(s).epoch, a.epoch) && pyTruthy(claim(s).done)
  // A merged lane is never retried, even when a relaunch keeps it in the retry list.
  const retryable = (s: string) => retry.has(s) && status(s) !== 'merged' && !worked(s)
  const running = [...by.keys()].filter((s) => pyEq(claim(s).epoch, a.epoch) && !pyTruthy(claim(s).done) && !FINISHED.has(status(s)))
  const depsOf = (s: string) => pyGet(by.get(s) ?? {}, 'deps', []) as string[]
  // The claim order: urgent lanes first, else as the plan lists them.
  const urgent = (l: Obj) => l.urgent === true
  const byUrgency = [...lanes].sort((x, y) => Number(urgent(y)) - Number(urgent(x)))
  const order = new Map<string, number>(byUrgency.map((l, i) => [l.slug as string, i]))
  const span = (s: string) => withTouched(by.get(s)!, state(s))
  // A lane holds its touches and hot group while it has a PR (or a pushed head) that has not landed,
  // whether it runs or not: an overlapping lane claimed now would start from a base without it.
  const holds = (s: string) => !SATISFIED.has(status(s)) && !running.includes(s) && (pyTruthy(state(s).pr) || pyTruthy(state(s).head))
  const others = otherRunLanes(ctx, a.run)
  // Lanes waiting on a lane another run is working on: this epoch goes on until it ends.
  const onOtherRun = new Set<string>()
  const memoDead = new Map<string, boolean>()
  const memoHeld = new Map<string, boolean>()

  // d will end this epoch without landing: it did (and is not run again), or a dep of it is dead,
  // so it will be skipped. Transitive, so a retried lane whose own dep is dead counts.
  const dead = (d: string): boolean => {
    let v = memoDead.get(d)
    if (v === undefined) {
      const st = status(d)
      if (SATISFIED.has(st) || running.includes(d)) v = false
      else if (worked(d) || (DEAD.has(st) && st !== 'skipped' && !retryable(d))) v = DEAD.has(st)
      else v = depsOf(d).some(dead)
      memoDead.set(d, v)
    }
    return v
  }
  // d waits for its owner (or stays open, ready), or builds on a lane that does: nothing in this
  // epoch lands it, so its dependents wait for a later relaunch.
  const held = (d: string): boolean => {
    let v = memoHeld.get(d)
    if (v === undefined) {
      const st = status(d)
      if (SATISFIED.has(st) || running.includes(d)) v = false
      else if (WAITING.has(st) && !retryable(d)) v = true
      else v = depsOf(d).some(held)
      memoHeld.set(d, v)
    }
    return v
  }

  const baseFix = a.base_fix === true
  const draining = () => exists(join(runDir(ctx, a.run), 'DRAIN'))
  // --base-fix: the worker's slots are full of held lanes, and only the base's fix may start.
  if (baseFix && (!red || draining())) return { done: true, skipped: [] }

  // This worker claimed a lane in this epoch that it is not running (the answer was lost on the
  // way to the workflow): offer it again before anything else.
  for (const s of running) {
    if (pyEq(claim(s).worker, a.worker) && !holding.has(s) && (!baseFix || by.get(s)!.fixesBase === true)) {
      // The claim set a retried lane active: show the status it was retried from, as the first answer did.
      const from = claim(s).retried_from
      return claimAnswer(a, s, by.get(s), { ...state(s), ...(pyTruthy(from) ? { status: from } : {}) }, pyTruthy(claim(s).retried), { reclaimed: true })
    }
  }
  const pending: string[] = []
  const waitingOwner: string[] = []
  const skipped: string[] = []
  // Lanes pending only on an overlap: slug -> the lane they wait on and why (shown by lw status).
  const waits = new Map<string, Obj>()
  // Lanes pending on deps: slug -> the deps that have not landed yet.
  const depWaits = new Map<string, string[]>()
  const noteWaits = async (s: string, w: Obj | null) => {
    const prev = asObj(state(s).waits_on)
    if (w) waits.set(s, w)
    if (pyEq(prev.lane ?? null, w ? w.lane : null) && pyEq(prev.why ?? null, w ? w.why : null)) return
    if (!w && !pyTruthy(state(s).waits_on)) return
    await updateState(ctx, a.run, s, { waits_on: w }, budget)
    states.set(s, { ...state(s), waits_on: w })
  }
  // While the base is red its fix goes first.
  const fixes = (l: Obj) => l.fixesBase === true
  for (const l of red ? [...byUrgency].sort((x, y) => Number(fixes(y)) - Number(fixes(x))) : byUrgency) {
    const s = l.slug as string
    const st = status(s)
    const ds = pyGet(l, 'deps', []) as string[]
    const retried = retryable(s) && !pyEq(claim(s).epoch, a.epoch)
    if (running.includes(s) || worked(s) || (baseFix && !fixes(l))) continue
    // A skipped lane runs after all once no dep of it is dead any more (retried, or landed by hand).
    const recovered = st === 'skipped' && !retried && !ds.some(dead)
    if (FINISHED.has(st) && !retried && !recovered) continue
    const deads = ds.filter(dead)
    if (deads.length) {
      await updateState(ctx, a.run, s, { status: 'skipped', notes: `deps did not land: ${deads.join(', ')}` }, budget)
      states.set(s, { ...state(s), status: 'skipped' })
      skipped.push(s)
      continue
    }
    if (ds.some(held)) {
      waitingOwner.push(s)
      continue
    }
    if (!ds.every((d) => SATISFIED.has(status(d)))) {
      await noteWaits(s, null)
      depWaits.set(s, ds.filter((d) => !SATISFIED.has(status(d))))
      pending.push(s)
      continue
    }
    // Overlap: with a running lane, or with a lane that holds an open PR. Two holders do not wait on
    // each other: the one earlier in the claim order goes first. Lanes of other runs count the same way, and
    // two holders of different runs (no plan order between them) both go once nothing runs.
    const local = [...running, ...[...by.keys()].filter((h) => h !== s && holds(h) && !(holds(s) && order.get(s)! < order.get(h)!))]
    // The lanes waiting for a green base cannot land before its fix: the fix does not wait on them.
    const foreign = others.filter((o) => (o.running || !holds(s)) && !(fixes(l) && o.waitsForBase))
    const blockers = [
      ...local.slice(0, running.length).map((h) => ({ name: h, span: () => span(h), otherRun: false })),
      ...foreign.filter((o) => o.running).map((o) => ({ name: o.name, span: () => o.span, otherRun: true })),
      ...local.slice(running.length).map((h) => ({ name: h, span: () => span(h), otherRun: false })),
      ...foreign.filter((o) => !o.running).map((o) => ({ name: o.name, span: () => o.span, otherRun: false })),
    ]
    let wait: Obj | null = null
    for (const b of red && fixes(l) ? blockers.filter((h) => !red.waiting.includes(h.name)) : blockers) {
      const why = conflict(span(s), b.span())
      if (why) {
        wait = { lane: b.name, why }
        if (b.otherRun) onOtherRun.add(s)
        break
      }
    }
    await noteWaits(s, wait)
    if (wait) {
      pending.push(s)
      continue
    }
    // A red base: no new lane but its fix (a lane with a worktree is resumed, not new).
    if ((draining() || (red && !fixes(l))) && !pyTruthy(state(s).worktree)) {
      pending.push(s)
      continue
    }
    // A lane that only waited on an overlap before has no previous state: it starts fresh.
    const prev = unclaimed(state(s)) ? {} : { ...state(s) }
    await updateState(ctx, a.run, s, {
      claim: { worker: a.worker, epoch: a.epoch, ts: nowRounded(), retried, ...(retried && st ? { retried_from: st } : {}) },
      ...(retried || recovered ? { status: 'active' } : {}),
      ...(pyTruthy(state(s).waits_on) ? { waits_on: null } : {}),
    }, budget)
    return claimAnswer(a, s, by.get(s), prev, retried, { skipped })
  }
  // Nothing runs and nothing was claimed: a lane that waits only on an open PR's overlap waits for a
  // later epoch (the holder retried and landed), so this epoch ends. It stays pending, never skipped.
  // A lane pending on deps that (transitively) wait on an overlap waits with them. So does one behind
  // a dep that ended stopped in this epoch (its review agent found no merge broker, #136): only a
  // relaunch resumes that dep, so the worker finishes instead of claiming forever.
  // A base fix that only waits (deps, an overlap with a running lane) is asked for again.
  if (baseFix) return pending.length ? null : { done: true, skipped, waiting_owner: waitingOwner }
  const stoppedHere = (d: string) => status(d) === 'stopped' && worked(d)
  const memoWaiting = new Map<string, boolean>()
  const waiting = (s: string): boolean => {
    let v = memoWaiting.get(s)
    if (v === undefined) {
      memoWaiting.set(s, false) // a dep cycle never counts as waiting
      const ds = depWaits.get(s)
      v = (waits.has(s) && !onOtherRun.has(s)) || (ds !== undefined && pending.includes(s) && ds.every((d) => (pending.includes(d) && waiting(d)) || stoppedHere(d)))
      memoWaiting.set(s, v)
    }
    return v
  }
  if (!running.length && pending.every(waiting)) {
    const waitingOn = pending.map((s) => waits.has(s)
      ? `${s} waits on ${waits.get(s)!.lane}: ${waits.get(s)!.why}`
      : `${s} waits on ${depWaits.get(s)!.join(', ')} (dep)`)
    return { done: true, skipped, waiting_owner: waitingOwner, ...(waitingOn.length ? { waiting_on: waitingOn } : {}) }
  }
  if (!running.length && draining()) return { done: true, drain: true, skipped, pending }
  return null
}

/**
 * Claim the next ready lane of a dependency-graph run for a worker, waiting up to --wait. Prints
 * {lane, prev (its saved state), retried}, {done: true} when nothing is left to claim and nothing
 * runs, {wait: true} at the deadline, or {stop: true}. --done records the lanes the worker
 * finished (slug=status,...) in the same call.
 */
export async function cmdClaim(a: Args, ctx: Ctx): Promise<void> {
  check(a.worker, NAME_RE, 'worker')
  check(a.epoch, NAME_RE, 'epoch')
  const budget = new LockBudget(a.wait as number)
  let plan = runPlan(ctx, a.run)
  if (!Object.hasOwn(plan, 'lanes')) throw new CliError(`${runDir(ctx, a.run)}/plan.json is not a dependency-graph plan (it needs lanes)`)
  const retry = new Set(String(a.retry ?? '').split(',').filter((x) => x))
  const holding = new Set(String(a.holding ?? '').split(',').filter((x) => x && x !== '-'))
  const claimLock = join(runDir(ctx, a.run), '.claim.lock')
  // Claims of different runs in one state directory go one at a time, so two never grant
  // overlapping lanes at once. Taken before the run's own lock.
  const stateLock = join(dirname(runDir(ctx, a.run)), '.claims.lock')
  // Finished lanes are recorded first, whatever happens next (a STOP included).
  await budget.with(claimLock, () => recordDone(a, ctx, budget))
  if (a.record_only) {
    out(ctx, { recorded: true })
    return
  }
  // A run the Python CLI started records the lanes its workers finish, but starts none (adopt.ts).
  refuseNewWork(ctx, a.run)
  const deadline = nowSecs() + waitSecs(a.wait)
  for (;;) {
    if (stopRequested(ctx, a.run)) {
      out(ctx, { stop: true })
      return
    }
    const red = await refreshBaseRed(ctx, a.run)
    const res = await budget.with(stateLock, () =>
      budget.with(claimLock, () => {
        // Read again on every pass: a lane added to the running run is claimable at once, and under
        // the lock no answer (done included) is decided on a plan lw plan add has since changed. A
        // plan that cannot be read keeps the last one.
        const now = runPlan(ctx, a.run)
        if (Object.hasOwn(now, 'lanes')) plan = now
        return claimOnce(a, ctx, plan, retry, holding, budget, red)
      }))
    if (res) {
      out(ctx, res)
      return
    }
    if (nowSecs() >= deadline) {
      out(ctx, { wait: true })
      return
    }
    await poll(ctx.env)
  }
}
