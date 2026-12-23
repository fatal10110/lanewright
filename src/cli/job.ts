// `lw job`: run a project's long command (a check, a test suite) detached in a lane's worktree and
// collect it in waits shorter than the agent's prompt cache lives. `job start` returns an id at
// once; `job wait` prints the exit code and a capped tail when the command has ended, else
// `pending`. Nothing here knows what the command is.
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ID_RE, SLUG_RE, laneWorktreeName, reviewWorktreeName } from '../shared/names.ts'
import type { Args } from './args.ts'
import { logTail } from './exec.ts'
import { CliError } from './errors.ts'
import { exists, writeAtomic } from './fsx.ts'
import { worktreesRoot } from './git.ts'
import { check, out, stopRequested } from './io.ts'
import type { Ctx } from './io.ts'
import { jobsDir, killJob, readJob, stopLaneJobs } from './jobstop.ts'
import type { Job } from './jobstop.ts'
import { pidAlive, procStarted, shellQuote, spawnDetached } from './proc.ts'
import { pyJson } from './pycompat.ts'
import { LockBudget, nowSecs, sharedWait } from './wait.ts'

/** `job wait` without --wait: under the 5 minutes a prompt cache lives. */
const DEFAULT_WAIT = 270

const running = (dir: string, n: number, job: Job): boolean => !exists(join(dir, `${n}.rc`)) && pidAlive(job.pid, job.started)

/** The numbers of a lane's job records. */
function numbers(dir: string): number[] {
  const res: number[] = []
  for (let n = 1; exists(join(dir, `${n}.json`)); n++) res.push(n)
  return res
}

const refuse = (ctx: Ctx, lane: string, error: string, more: Record<string, unknown> = {}): number => {
  out(ctx, { ok: false, refused: true, lane, error, ...more })
  return 1
}

/**
 * Start `bash -c <command>` detached at the root of the lane's (or, with --review, its review)
 * worktree. One argument is a shell command line; several are the words of one command. Refuses in a
 * stopping run, without the worktree, and while the same command still runs there (it prints that
 * job's id: wait for it).
 */
async function start(a: Args, ctx: Ctx): Promise<number | void> {
  if (a.lane === null) throw new CliError('job start needs --lane')
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const words = a.command as string[]
  if (!words.join('').trim()) throw new CliError('job start needs a command after --')
  const command = words.length === 1 ? words[0]! : words.map(shellQuote).join(' ')
  const review = a.review === true
  ctx.config.needRepo()
  const stopping = `run ${String(a.run)} is stopping: start no job`
  if (stopRequested(ctx, a.run)) return refuse(ctx, slug, stopping)
  const worktree = join(worktreesRoot(ctx), review ? reviewWorktreeName(slug) : laneWorktreeName(slug))
  if (!exists(join(worktree, '.git'))) return refuse(ctx, slug, `lane ${slug} has no worktree at ${worktree}: run lw worktree first`)
  const dir = jobsDir(ctx, a.run, slug)
  mkdirSync(dir, { recursive: true })
  return new LockBudget().with(join(dir, '.jobs.lock'), async () => {
    const taken = numbers(dir)
    for (const n of taken) {
      const job = readJob(join(dir, `${n}.json`))
      if (job !== null && job.cmd === command && job.review === review && running(dir, n, job)) {
        return refuse(ctx, slug, `this command already runs as job ${slug}.${n}: wait for it with lw job wait`, { id: `${slug}.${n}` })
      }
    }
    const n = taken.length + 1
    const log = join(dir, `${n}.log`)
    const rc = join(dir, `${n}.rc`)
    // The exit code goes to a temporary file first, so a reader never sees it half written.
    const proc = spawnDetached('bash -c "$LW_JOB_CMD"; echo $? > "$LW_JOB_RC.tmp" && mv "$LW_JOB_RC.tmp" "$LW_JOB_RC"', {
      cwd: worktree, logFile: log, env: { ...ctx.env, LW_JOB_CMD: command, LW_JOB_RC: rc },
    })
    const job: Job = { cmd: command, review, pid: proc.pid, started: procStarted(proc.pid), ts: nowSecs() }
    writeAtomic(join(dir, `${n}.json`), pyJson(job))
    // A stop that came while it started would have found no record of it.
    if (stopRequested(ctx, a.run)) {
      await killJob(job)
      return refuse(ctx, slug, stopping)
    }
    out(ctx, { ok: true, id: `${slug}.${n}`, log })
  })
}

/**
 * Wait, at most --wait seconds, for a job to end. `ok` is true only for exit code 0: a command that
 * was killed leaves no exit code and has failed. A stop request ends the job and the wait.
 */
async function wait(a: Args, ctx: Ctx): Promise<void> {
  if (a.id === null) throw new CliError('job wait needs --id')
  const id = check(a.id, ID_RE, 'job id')
  const [slug = '', num = ''] = id.split('.')
  const dir = SLUG_RE.test(slug) && /^\d+$/.test(num) ? jobsDir(ctx, a.run, slug) : null
  const job = dir === null ? null : readJob(join(dir, `${num}.json`))
  if (dir === null || job === null) throw new CliError(`no job ${id} in run ${String(a.run)}`)
  const n = Number(num)
  const log = join(dir, `${n}.log`)
  const rc = join(dir, `${n}.rc`)
  const turn = sharedWait(ctx, a.run, `${slug}.${job.review ? 'review' : 'impl'}`, a.wait ?? DEFAULT_WAIT)
  const deadline = nowSecs() + turn.secs
  // The wrapper may write its code and exit between the two looks.
  while (running(dir, n, job) && !stopRequested(ctx, a.run) && nowSecs() < deadline) await sleep(200)
  if (running(dir, n, job)) {
    if (!stopRequested(ctx, a.run)) {
      turn.end()
      out(ctx, { id, done: false, pending: true, secs: Math.round(nowSecs() - job.ts), log, ...turn.note() })
      return
    }
    await stopLaneJobs(ctx, a.run, slug)
  }
  const ended = exists(rc)
  const code = ended ? Number(readFileSync(rc, 'utf8').trim()) : null
  // What it left running in its session (a backgrounded command) goes with it.
  await killJob(job)
  turn.end()
  out(ctx, {
    id, done: true, ok: code === 0, exit: code, secs: Math.round((ended ? statSync(rc).mtimeMs / 1000 : nowSecs()) - job.ts), log,
    tail: logTail(log),
    ...(ended ? {} : { killed: true, error: 'the command was killed and left no exit code: it failed' }),
  })
}

export async function cmdJob(a: Args, ctx: Ctx): Promise<number | void> {
  return a.action === 'start' ? start(a, ctx) : wait(a, ctx)
}
