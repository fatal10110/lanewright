// lw landed: record a lane whose PR was merged outside the run (by hand, after the permission
// system refused the merge agent). It reads the PR through the REST API and refuses unless it is
// merged; then it records status=merged, merge_sha, pr and a note in the lane state, and closes
// the lane's issues when the PR merged into a branch other than the repository's default one
// (GitHub closes linked issues only for merges into the default branch). Every gh call runs
// outside the lane's `.state` lock, which is the only lock this command takes.
import { join } from 'node:path'
import { SLUG_RE } from '../shared/names.ts'
import type { Args } from './args.ts'
import { CliError } from './errors.ts'
import { readJson } from './fsx.ts'
import { ghApi, ghRepo, ghWrite, isGhFailure } from './github.ts'
import { check, laneDir, out } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj, updateState } from './mailbox.ts'
import type { Obj } from './mailbox.ts'
import { planLanes, runPlan } from './plan.ts'
import { pyTruthy } from './pycompat.ts'
import { LockBudget } from './wait.ts'

/** The issue numbers the run's plan lists for a lane ([] when the plan or the lane has none). */
export function laneIssues(ctx: Ctx, run: unknown, slug: string): number[] {
  const l = planLanes(runPlan(ctx, run)).map(asObj).find((x) => x.slug === slug)
  const issues = l && Array.isArray(l.issues) ? l.issues : []
  return issues.filter((n): n is number => Number.isInteger(n) && (n as number) > 0)
}

/** Close the issues that are still open; failures are reported, not thrown. */
function closeIssues(ctx: Ctx, repo: string, issues: number[]): { closed: number[], already_closed: number[], failed: Obj[] } {
  const res = { closed: [] as number[], already_closed: [] as number[], failed: [] as Obj[] }
  for (const n of issues) {
    try {
      if (asObj(ghApi(ctx, `repos/${repo}/issues/${n}`)).state === 'closed') {
        res.already_closed.push(n)
        continue
      }
      ghWrite(ctx, 'PATCH', `repos/${repo}/issues/${n}`, { state: 'closed', state_reason: 'completed' })
      res.closed.push(n)
    } catch (e) {
      if (!isGhFailure(e)) throw e
      res.failed.push({ issue: n, error: e.message })
    }
  }
  return res
}

export async function cmdLanded(a: Args, ctx: Ctx): Promise<number> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const repo = ghRepo(ctx)
  if (!repo) throw new CliError('lw landed: the profile names no repo')
  const st = asObj(readJson(join(laneDir(ctx, a.run, slug), 'state.json'), {}))
  const pr = pyTruthy(a.pr) ? Number(a.pr) : Number(st.pr)
  if (!Number.isInteger(pr) || pr <= 0) throw new CliError(`lw landed: lane ${slug} has no PR in its state; pass --pr`)
  let p: Obj
  let defaultBranch: unknown
  try {
    p = asObj(ghApi(ctx, `repos/${repo}/pulls/${pr}`))
    if (!pyTruthy(p.merged)) {
      // Refused: nothing is recorded, and the exit status says so.
      out(ctx, { status: 'not_merged', lane: slug, pr, state: p.state ?? null, error: `PR #${pr} is ${String(p.state ?? 'not merged')}, not merged: nothing recorded` })
      return 1
    }
    defaultBranch = asObj(ghApi(ctx, `repos/${repo}`)).default_branch
  } catch (e) {
    if (!isGhFailure(e)) throw e
    out(ctx, { lane: slug, pr, error: e.message })
    return 1
  }
  const mergeSha = p.merge_commit_sha ?? null
  const base = asObj(p.base).ref ?? null
  await updateState(ctx, a.run, slug, { status: 'merged', merge_sha: mergeSha, pr, notes: `PR #${pr} merged outside the run (lw landed)` }, new LockBudget())
  const res: Obj = { status: 'merged', lane: slug, pr, merge_sha: mergeSha, base, default_branch: defaultBranch ?? null }
  // A merge into the default branch closes the PR's linked issues on GitHub's side.
  if (pyTruthy(base) && pyTruthy(defaultBranch) && base === defaultBranch) {
    res.issues_closed_by_github = true
    out(ctx, res)
    return 0
  }
  const c = closeIssues(ctx, repo, laneIssues(ctx, a.run, slug))
  Object.assign(res, { issues_closed: c.closed, issues_already_closed: c.already_closed })
  if (c.failed.length) res.issues_failed = c.failed
  out(ctx, res)
  return c.failed.length ? 1 : 0
}
