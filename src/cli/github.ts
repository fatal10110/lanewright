// GitHub through the gh CLI (the old Python CLI: gh_api, gh_graphql, pr_state, check_summary, cmd_ci_wait,
// unresolved_threads). LW_GH names the gh command (the tests' fake gh); every call has a 120 s
// timeout, and a timeout is a plain error (exit 1). A gh failure is a GhError that keeps the whole
// message: decisions read all of it, and only what is printed is cut to its last 300 characters.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import type { Args } from './args.ts'
import { ciPollSecs, ghCommand } from './config.ts'
import { CliError } from './errors.ts'
import { touchAlive } from './fsx.ts'
import { out, runDir, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, isObj } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { pyRepr, pySorted, pyStr, pyStrip, pyTruthy } from './pycompat.ts'
import { nowSecs, waitSecs } from './wait.ts'
import { setTimeout as sleep } from 'node:timers/promises'

const GH_TIMEOUT_MS = 120_000
/** How much of a gh error message is printed (the old Python CLI's RuntimeError text). */
const SHOWN = 300

/** gh exited non-zero. `message` is what gets printed; `full` is the whole text decisions read. */
export class GhError extends Error {
  readonly full: string
  constructor(full: string) {
    super(full.slice(-SHOWN))
    this.name = 'GhError'
    this.full = full
  }
}

/** gh's answer is not what was expected (the old Python CLI's KeyError and ValueError). */
export class DataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DataError'
  }
}

/** The errors a polling command counts and retries (three in a row end it with state "error"). */
export const isGhFailure = (e: unknown): e is GhError | DataError => e instanceof GhError || e instanceof DataError

/** obj[k1][k2]...: a missing key is a DataError naming it, like Python's KeyError. */
export function dig(obj: unknown, ...keys: string[]): unknown {
  let cur = obj
  for (const k of keys) {
    if (!isObj(cur) || !Object.hasOwn(cur, k)) throw new DataError(pyRepr(k))
    cur = cur[k]
  }
  return cur
}

function gh(ctx: Ctx, args: string[]): unknown {
  const cmd = ghCommand(ctx.env)
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT') throw new CliError(`${cmd} ${args.slice(0, 2).join(' ')}: timed out after ${GH_TIMEOUT_MS / 1000} s`)
    throw new CliError(`${cmd}: ${r.error.message}`)
  }
  if (r.status !== 0) throw new GhError(pyStrip(r.stderr || r.stdout))
  try {
    return JSON.parse(r.stdout)
  } catch (e) {
    throw new DataError(`gh api: not JSON: ${(e as Error).message}`)
  }
}

export function ghApi(ctx: Ctx, path: string): unknown {
  return gh(ctx, ['api', path])
}

/** A GraphQL call: ints go with -F (typed), strings with -f; null variables are left out. */
export function ghGraphql(ctx: Ctx, query: string, variables: Record<string, string | number | null>): unknown {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(variables)) {
    if (v !== null) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
  }
  return gh(ctx, args)
}

/** A write call: `gh api -X <method> <path> -f key=value ...` (string fields). */
export function ghWrite(ctx: Ctx, method: string, path: string, fields: Record<string, string>): unknown {
  const args = ['api', '-X', method, path]
  for (const [k, v] of Object.entries(fields)) args.push('-f', `${k}=${v}`)
  return gh(ctx, args)
}

export function ghRepo(ctx: Ctx): string {
  return String(ctx.config.ghRepo)
}

export function prState(ctx: Ctx, pr: number): Obj {
  const p = asObj(ghApi(ctx, `repos/${ghRepo(ctx)}/pulls/${pr}`))
  const merged = pyTruthy(p.merged)
  const res: Obj = {
    pr, state: p.state ?? null, merged, merge_sha: merged ? (p.merge_commit_sha ?? null) : '',
    draft: pyTruthy(p.draft), head: dig(p, 'head', 'sha'), branch: dig(p, 'head', 'ref'), mergeable_state: p.mergeable_state ?? null,
  }
  if (!merged) {
    const cmp = asObj(ghApi(ctx, `repos/${ghRepo(ctx)}/compare/${String(dig(p, 'base', 'ref'))}...${String(dig(p, 'head', 'sha'))}`))
    res.behind_by = cmp.behind_by ?? null
  }
  return res
}

export async function cmdPrState(a: Args, ctx: Ctx): Promise<void> {
  try {
    out(ctx, prState(ctx, a.pr as number))
  } catch (e) {
    if (!isGhFailure(e)) throw e
    out(ctx, { error: e.message })
  }
}

export interface CheckSummary {
  pending: string[]
  failed: Obj[]
  passed: string[]
  missing: string[]
  /** True when the head has no check run and no commit status at all: nothing started. */
  none: boolean
}

const runId = (r: Obj): number => (pyTruthy(r.id) ? Number(r.id) : 0)

/** Every check run and commit status on a head, the newest run of each name, sorted into buckets. */
export function checkSummary(ctx: Ctx, head: unknown): CheckSummary {
  const repo = ghRepo(ctx)
  const runs: Obj[] = []
  for (let page = 1; page <= 10; page++) {
    const d = asObj(ghApi(ctx, `repos/${repo}/commits/${String(head)}/check-runs?per_page=100&page=${page}`))
    const got = Array.isArray(d.check_runs) ? d.check_runs.map(asObj) : []
    runs.push(...got)
    if (got.length < 100) break
  }
  // Commit statuses (older CI integrations) count as checks too, by context.
  const sd = asObj(ghApi(ctx, `repos/${repo}/commits/${String(head)}/status?per_page=100`))
  for (const st of (Array.isArray(sd.statuses) ? sd.statuses.map(asObj) : [])) {
    const state = st.state
    runs.push({
      id: pyTruthy(st.id) ? st.id : 0, name: Object.hasOwn(st, 'context') ? st.context : '', details_url: pyTruthy(st.target_url) ? st.target_url : '',
      status: state === 'success' || state === 'failure' || state === 'error' ? 'completed' : 'in_progress',
      conclusion: state !== 'error' ? (state ?? null) : 'failure',
    })
  }
  const latest = new Map<string, Obj>()
  for (const r of runs) { // a rerun adds a newer run of the same name; keep the newest
    const n = Object.hasOwn(r, 'name') ? pyStr(r.name) : ''
    const prev = latest.get(n)
    if (prev === undefined || runId(r) > runId(prev)) latest.set(n, r)
  }
  const res: CheckSummary = { pending: [], failed: [], passed: [], missing: [], none: false }
  for (const n of pySorted(latest.keys())) {
    const r = latest.get(n) as Obj
    if (r.status !== 'completed') res.pending.push(n)
    else if (r.conclusion === 'success' || r.conclusion === 'neutral' || r.conclusion === 'skipped') res.passed.push(n)
    else {
      const url = pyTruthy(r.details_url) ? String(r.details_url) : ''
      const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url)
      res.failed.push({ name: n, conclusion: r.conclusion ?? null, run_id: m ? m[1] : '', job_id: m ? m[2] : '' })
    }
  }
  if (!latest.size) {
    res.missing = ['(no check runs yet)']
    res.none = true
    return res
  }
  const names = [...latest.keys()]
  res.missing = ctx.config.requiredChecks.map(String).filter((c) => !names.some((n) => n === c || n.startsWith(`${c} `)))
  return res
}

/** Refresh a broker's alive marker (a long wait must not look like a dead broker). */
export function keepBrokerAlive(ctx: Ctx, a: Args): void {
  if (pyTruthy(a.broker)) touchAlive(join(runDir(ctx, a.run), `broker-${String(a.broker)}.alive`))
}

/** Wait (up to --wait seconds) until every check run on the head has finished; one compact answer. */
export async function cmdCiWait(a: Args, ctx: Ctx): Promise<void> {
  const deadline = nowSecs() + waitSecs(a.wait)
  const pollS = ciPollSecs(ctx.env)
  let errors = 0
  for (;;) {
    keepBrokerAlive(ctx, a)
    let pending: string[]
    let failed: Obj[]
    let missing: string[]
    try {
      const s = checkSummary(ctx, a.head)
      ;({ pending, failed, missing } = s)
      errors = 0
      if (failed.length && !pending.length) {
        out(ctx, { state: 'failure', head: a.head, failed, passed: s.passed.length })
        return
      }
      if (!pending.length && !missing.length) {
        out(ctx, { state: 'success', head: a.head, passed: s.passed.length })
        return
      }
    } catch (e) {
      if (!isGhFailure(e)) throw e
      errors++
      if (errors >= 3) {
        out(ctx, { state: 'error', head: a.head, error: e.message })
        return
      }
      pending = ['?']
      failed = []
      missing = []
    }
    if (stopRequested(ctx, a.run)) {
      out(ctx, { state: 'pending', head: a.head, stop: true })
      return
    }
    if (nowSecs() >= deadline) {
      out(ctx, { state: 'pending', head: a.head, pending, missing, failed_so_far: failed })
      return
    }
    await sleep(pollS * 1000)
  }
}

const THREADS_QUERY = `query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n){
reviewThreads(first:100,after:$c){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line
comments(first:1){nodes{author{login} body url}}}}}}}`

/** A GraphQL refusal: decided on gh's whole message, never on the cut one that gets printed. */
export const graphqlRefused = (e: unknown): boolean => e instanceof GhError && e.full.toLowerCase().includes('graphql')

/**
 * Unresolved review threads of a PR: GraphQL, or where GraphQL is refused, the REST route that
 * environment offers (repos/<repo>/pulls/<pr>/ccr/review_threads).
 */
export function unresolvedThreads(ctx: Ctx, pr: number): Obj[] {
  const repo = ghRepo(ctx)
  const slash = repo.indexOf('/')
  if (slash < 0) throw new DataError('not enough values to unpack (expected 2, got 1)')
  const [owner, name] = [repo.slice(0, slash), repo.slice(slash + 1)]
  let nodes: unknown[] = []
  try {
    let cursor: string | null = null
    for (;;) {
      const d = ghGraphql(ctx, THREADS_QUERY, { o: owner, r: name, n: pr, c: cursor })
      const rt = asObj(dig(d, 'data', 'repository', 'pullRequest', 'reviewThreads'))
      const got = dig(rt, 'nodes')
      if (Array.isArray(got)) nodes.push(...got)
      if (!pyTruthy(dig(rt, 'pageInfo', 'hasNextPage'))) break
      cursor = String(dig(rt, 'pageInfo', 'endCursor'))
    }
  } catch (e) {
    if (!graphqlRefused(e)) throw e
    const got = ghApi(ctx, `repos/${repo}/pulls/${pr}/ccr/review_threads`)
    if (isObj(got)) {
      const v = pyTruthy(got.threads) ? got.threads : pyTruthy(got.review_threads) ? got.review_threads : []
      nodes = Array.isArray(v) ? v : []
    } else {
      nodes = Array.isArray(got) ? got : []
    }
  }
  const open: Obj[] = []
  for (const raw of nodes) {
    const t = asObj(raw)
    if (pyTruthy(t.isResolved) || pyTruthy(t.is_resolved) || pyTruthy(t.resolved)) continue
    let first: Obj = {}
    if (isObj(t.comments)) {
      const ns = asObj(t.comments).nodes
      first = pyTruthy(ns) && Array.isArray(ns) ? asObj(ns[0]) : {}
    }
    const where = `${Object.hasOwn(t, 'path') ? pyStr(t.path) : ''}:${pyTruthy(t.line) ? pyStr(t.line) : ''}`
    const author = asObj(first.author)
    open.push({ id: t.id ?? null, where, author: pyTruthy(author.login) ? author.login : '', url: Object.hasOwn(first, 'url') ? first.url : '' })
  }
  return open
}

// GitHub closes an issue for any of these words before its reference, whatever stands before the
// word: "does not close #5" closes #5 too.
const closingRe = () => /\b(close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?:\s*:\s*|\s+)((?:https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#|GH-)(\d+))(?!\w)/gi

/** An issue of this repository is its number, one of another repository "owner/repo#n". */
export type IssueRef = number | string

function issueRef(repo: string, other: string | undefined, n: number): IssueRef {
  return other && other.toLowerCase() !== repo.toLowerCase() ? `${other}#${n}` : n
}

export function closingRefs(text: string, repo: string): IssueRef[] {
  return [...text.matchAll(closingRe())].map((m) => issueRef(repo, m[3] ?? m[4], Number(m[5])))
}

/** A PR description as GitHub links it: nothing in code or in an HTML comment counts. */
export function withoutCode(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, 'code')
    .replace(/(`+)(?:(?!\1|\n[ \t]*\n)[\s\S])+?\1/g, 'code')
}

/** The same text with each listed reference no longer closing: "fixes #5" becomes "fixes issue #5". */
export function defuse(text: string, repo: string, refs: ReadonlySet<IssueRef>): string {
  return text.replace(closingRe(), (all, word: string, ref: string, url: string | undefined, other: string | undefined, n: string) =>
    refs.has(issueRef(repo, url ?? other, Number(n))) ? `${word} issue ${ref}` : all)
}

/** Would closing this reference change anything: an open issue (not a PR, not a number nobody has). */
export function openIssue(ctx: Ctx, ref: IssueRef): boolean {
  const [repo, n] = typeof ref === 'number' ? [ghRepo(ctx), ref] : ref.split('#') as [string, string]
  try {
    const i = asObj(ghApi(ctx, `repos/${repo}/issues/${n}`))
    return (i.pull_request === undefined || i.pull_request === null) && i.state !== 'closed'
  } catch (e) {
    // 404: no such issue; 410: the repository has issues turned off.
    if (e instanceof GhError && /HTTP (404|410)/.test(e.full)) return false
    throw e
  }
}

const CLOSING_QUERY = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){
closingIssuesReferences(first:100){nodes{number repository{nameWithOwner}}}}}}`

/** What GitHub itself lists as closed by the PR (links made by hand included); [] where GraphQL is refused. */
function linkedIssues(ctx: Ctx, pr: number): IssueRef[] {
  const repo = ghRepo(ctx)
  const [owner, name] = repo.split('/') as [string, string]
  try {
    const d = ghGraphql(ctx, CLOSING_QUERY, { o: owner, r: name, n: pr })
    const nodes = asObj(dig(d, 'data', 'repository', 'pullRequest', 'closingIssuesReferences')).nodes
    return (Array.isArray(nodes) ? nodes : []).map((x) => issueRef(repo, String(dig(x, 'repository', 'nameWithOwner')), Number(dig(x, 'number'))))
  } catch (e) {
    if (!graphqlRefused(e)) throw e
    return []
  }
}

/**
 * What merging a PR would close: `description` from the PR itself, `title` and `message` the squash
 * commit GitHub would write by default (from the repository's settings).
 */
export function mergeTexts(ctx: Ctx, pr: number): { description: IssueRef[], title: string, message: string } {
  const repo = ghRepo(ctx)
  const p = asObj(ghApi(ctx, `repos/${repo}/pulls/${pr}`))
  const prTitle = String(p.title ?? '')
  const body = String(p.body ?? '')
  const commits: string[] = []
  // GitHub lists at most 250 commits of a PR.
  for (let page = 1; page <= 3; page++) {
    const got = ghApi(ctx, `repos/${repo}/pulls/${pr}/commits?per_page=100&page=${page}`)
    const list = Array.isArray(got) ? got : []
    commits.push(...list.map((c) => String(dig(c, 'commit', 'message'))))
    if (list.length < 100) break
  }
  const settings = asObj(ghApi(ctx, `repos/${repo}`))
  const single = commits.length === 1 ? commits[0]!.split('\n') : null
  const title = `${single && settings.squash_merge_commit_title !== 'PR_TITLE' ? single[0] : prTitle} (#${pr})`
  const mode = settings.squash_merge_commit_message
  const message = mode === 'PR_BODY' ? body
    : mode === 'BLANK' ? ''
      : single ? single.slice(1).join('\n').trim()
        : commits.map((c) => `* ${c}`).join('\n\n')
  return { description: [...closingRefs(withoutCode(body), repo), ...linkedIssues(ctx, pr)], title, message }
}
