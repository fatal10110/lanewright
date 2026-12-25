// cli/lw-main.mjs: parse the command line, load the config, dispatch. The contract with agents:
//   success           one JSON object on stdout, exit 0
//   error             plain text on stderr, exit 1 (Python's SystemExit(msg))
//   usage error       usage line and `lw <cmd>: error: ...` on stderr, exit 2 (argparse)
//   stopcheck         a plain-text banner on stdout and exit 3, or nothing and exit 0
// The exit status is always set with process.exitCode, never process.exit(), so a large JSON
// object written to a pipe is not cut off.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { COMMANDS, parseCli } from './args.ts'
import type { Args } from './args.ts'
import { Config, NO_STATE_COMMANDS, STATE_REQUIRED, stateFromEnv } from './config.ts'
import type { Env } from './config.ts'
import { adoptSilently } from './adopt.ts'
import { cmdAgents } from './agents.ts'
import { cmdAnswer, cmdAnswerWait, cmdAsk, cmdRequest, cmdRetire, cmdTake } from './brokers.ts'
import { cmdBarrier, cmdFinishTrack, cmdLock, cmdPause, cmdResume, cmdStop, cmdStopcheck } from './coord.ts'
import { cmdRecover } from './recover.ts'
import { cmdEngine } from './engine.ts'
import { CliError, UsageError } from './errors.ts'
import { cmdExec } from './exec.ts'
import { cmdJob } from './job.ts'
import { cmdGate, cmdOwnerApprove } from './gates.ts'
import { cmdEnsureBase, cmdHeadCheck, cmdLocalMerge, cmdTouched, cmdWorktree } from './git.ts'
import { cmdCiWait, cmdPrState } from './github.ts'
import { cmdLanded } from './landed.ts'
import type { Ctx, Streams } from './io.ts'
import { LockError } from './lock.ts'
import { beginCall } from './metrics.ts'
import { cmdMetrics } from './metrics-report.ts'
import { cmdDrain, cmdNote, cmdRecv, cmdSend, cmdState, cmdStatus } from './mailbox.ts'
import { cmdClaim, cmdGraph, cmdLaneDef, cmdReleaseWorker, cmdValidate } from './plan.ts'
import { cmdPlan } from './planadd.ts'
import { cmdProfile } from './profile.ts'
import { pyTruthy } from './pycompat.ts'
import { cmdWatch } from './watch.ts'

/** A command: its exit status (0 when it returns nothing). */
export type Handler = (a: Args, ctx: Ctx) => Promise<number | void>

/** The commands this CLI runs. Every other command of the table is refused with exit 1. */
export const HANDLERS: Readonly<Record<string, Handler>> = {
  send: cmdSend,
  recv: cmdRecv,
  note: cmdNote,
  drain: cmdDrain,
  state: cmdState,
  status: cmdStatus,
  watch: cmdWatch,
  ask: cmdAsk,
  'answer-wait': cmdAnswerWait,
  answer: cmdAnswer,
  take: cmdTake,
  retire: cmdRetire,
  request: cmdRequest,
  lock: cmdLock,
  barrier: cmdBarrier,
  'finish-track': cmdFinishTrack,
  stop: cmdStop,
  resume: cmdResume,
  recover: cmdRecover,
  engine: cmdEngine,
  stopcheck: cmdStopcheck,
  pause: cmdPause,
  validate: cmdValidate,
  graph: cmdGraph,
  plan: cmdPlan,
  claim: cmdClaim,
  'lane-def': cmdLaneDef,
  'release-worker': cmdReleaseWorker,
  agents: cmdAgents,
  metrics: cmdMetrics,
  profile: cmdProfile,
  worktree: cmdWorktree,
  exec: cmdExec,
  job: cmdJob,
  'pr-state': cmdPrState,
  'ci-wait': cmdCiWait,
  gate: cmdGate,
  'head-check': cmdHeadCheck,
  touched: cmdTouched,
  'owner-approve': cmdOwnerApprove,
  'ensure-base': cmdEnsureBase,
  'local-merge': cmdLocalMerge,
  landed: cmdLanded,
}

/** `lw agents` needs the state dir only to install into the project's own .claude/agents. */
const needsState = (a: Args) => !NO_STATE_COMMANDS.has(a.cmd) && !(a.cmd === 'agents' && (!a.install || pyTruthy(a.dir)))

export interface MainOptions {
  io: Streams
  env: Env
  cwd: string
  cliPath: string
  handlers?: Readonly<Record<string, Handler>>
}

/** The exit status a thrown error maps to. */
function exitCodeOf(e: unknown): number {
  if (e instanceof UsageError) return 2
  if (e instanceof CliError) return e.code
  if (e instanceof LockError) return e.exitCode
  return 1
}

/** Run one command line; returns the exit status. Never throws. */
export async function main(argv: readonly string[], opts: MainOptions): Promise<number> {
  const { io } = opts
  try {
    const parsed = parseCli(argv, COMMANDS, stateFromEnv(opts.env))
    if ('help' in parsed) {
      io.stdout(parsed.help)
      return 0
    }
    const a = parsed.args
    const handler = (opts.handlers ?? HANDLERS)[a.cmd]
    let config = new Config()
    if (a.state) config = Config.load(a.state)
    else if (needsState(a)) throw new CliError(STATE_REQUIRED)
    if (!handler) throw new CliError(`lw ${a.cmd}: not available in this version of the Node CLI yet`)
    const stopRun = typeof a.run === 'string' && a.run ? a.run : null
    const ctx: Ctx = { config, stopRun, io, env: opts.env, cwd: opts.cwd, cliPath: opts.cliPath }
    const call = beginCall(ctx, a)
    if (call) ctx.io = call.io
    // A run this CLI works on is adopted silently, unless the Python CLI started it (adopt.ts).
    if (stopRun) adoptSilently(ctx, stopRun)
    let code: number
    try {
      code = (await handler(a, ctx)) ?? 0
    } catch (e) {
      call?.end(exitCodeOf(e))
      throw e
    }
    call?.end(code)
    return code
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${e.usage}\n${e.prog}: error: ${e.message}\n`)
    } else if (e instanceof CliError || e instanceof LockError) {
      io.stderr(`${e.message}\n`)
    } else {
      io.stderr(`lw: internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
    }
    return exitCodeOf(e)
  }
}

/** The entry file next to this bundle (cli/lw.mjs), resolved: the `cli` a resolved profile records. */
export function entryPath(): string {
  const p = fileURLToPath(new URL('./lw.mjs', import.meta.url))
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** What cli/lw.mjs calls: the process's own command line and streams. */
export async function cli(): Promise<void> {
  process.exitCode = await main(process.argv.slice(2), {
    io: { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) },
    env: process.env,
    cwd: process.cwd(),
    cliPath: entryPath(),
  })
}
