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
import { cmdStopcheck } from './coord.ts'
import { CliError, UsageError } from './errors.ts'
import type { Ctx, Streams } from './io.ts'
import { cmdGraph, cmdValidate } from './plan.ts'
import { cmdProfile } from './profile.ts'

/** A command: its exit status (0 when it returns nothing). */
export type Handler = (a: Args, ctx: Ctx) => Promise<number | void>

/** The commands this CLI runs. Every other command of the table is refused with exit 1. */
export const HANDLERS: Readonly<Record<string, Handler>> = {
  profile: cmdProfile,
  validate: cmdValidate,
  graph: cmdGraph,
  stopcheck: cmdStopcheck,
}

export interface MainOptions {
  io: Streams
  env: Env
  cwd: string
  cliPath: string
  handlers?: Readonly<Record<string, Handler>>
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
    else if (!NO_STATE_COMMANDS.has(a.cmd)) throw new CliError(STATE_REQUIRED)
    if (!handler) throw new CliError(`lw ${a.cmd}: not available in this version of the Node CLI yet`)
    const stopRun = typeof a.run === 'string' && a.run ? a.run : null
    const ctx: Ctx = { config, stopRun, io, env: opts.env, cwd: opts.cwd, cliPath: opts.cliPath }
    return (await handler(a, ctx)) ?? 0
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${e.usage}\n${e.prog}: error: ${e.message}\n`)
      return 2
    }
    if (e instanceof CliError) {
      io.stderr(`${e.message}\n`)
      return e.code
    }
    io.stderr(`lw: internal error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
    return 1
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
