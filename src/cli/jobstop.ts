// Stopping the detached jobs of `lw job`: at the run's stop, when a lane ends and when its worktree
// is removed. Apart from job.ts so that mailbox.ts, git.ts and coord.ts can use it without a cycle.
import { join } from 'node:path'
import { exists, globSorted, listSorted, readJson } from './fsx.ts'
import { laneDir, runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { killSession, procStarted, signalable } from './proc.ts'

/** A job's record, `<lane dir>/jobs/<n>.json`, beside its `<n>.log` and `<n>.rc`. */
export interface Job {
  cmd: string
  review: boolean
  pid: number
  started: string | null
  ts: number
}

export const jobsDir = (ctx: Ctx, run: unknown, lane: unknown): string => join(laneDir(ctx, run, lane), 'jobs')

export function readJob(file: string): Job | null {
  const j = readJson(file, null) as Partial<Job> | null
  return j !== null && typeof j === 'object' && typeof j.cmd === 'string' && Number.isInteger(j.pid) ? j as Job : null
}

/**
 * Stop what is left of a job: its whole session, so the children it started (and left behind) go
 * too. Never a session whose leader's pid now belongs to another process.
 */
export async function killJob(job: Job): Promise<void> {
  if (job.pid <= 1) return
  const now = signalable(job.pid) ? procStarted(job.pid) : null
  if (now && job.started && now !== job.started) return
  await killSession(job.pid)
}

/** End a lane's jobs; with `review` true, only those of its review worktree. */
export async function stopLaneJobs(ctx: Ctx, run: unknown, lane: unknown, review = false): Promise<void> {
  const dir = jobsDir(ctx, run, lane)
  if (!exists(dir)) return
  for (const file of globSorted(dir, '*.json')) {
    const job = readJob(file)
    if (job !== null && (!review || job.review)) await killJob(job)
  }
}

/** End the jobs of every lane of a run. */
export async function stopRunJobs(ctx: Ctx, run: unknown): Promise<void> {
  const lanes = join(runDir(ctx, run), 'lanes')
  if (!exists(lanes)) return
  await Promise.all(listSorted(lanes).map((lane) => stopLaneJobs(ctx, run, lane)))
}
