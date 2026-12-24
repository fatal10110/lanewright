// What a command handler gets: the loaded config, the run it serves, and its output streams.
// out() is the one way a command prints its result: one JSON object on a line, in Python's
// json.dumps format, with "stop": true added while the run is stopping (the old Python CLI: out()).
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { NAME_RE, SLUG_RE } from '../shared/names.ts'
import { STATE_REQUIRED } from './config.ts'
import type { Config, Env } from './config.ts'
import { CliError } from './errors.ts'
import { exists } from './fsx.ts'
import { pyJson, pyRepr } from './pycompat.ts'

export interface Streams {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

export interface Ctx {
  config: Config
  /** The --run of the command, if it has one: its JSON output carries "stop": true while it stops. */
  stopRun: string | null
  io: Streams
  env: Env
  cwd: string
  /** The CLI's own entry file (cli/lw.mjs), recorded as `cli` in a resolved profile. */
  cliPath: string
}

/** check(): a value that must fully match a name pattern, else `bad <what>: <repr>`. */
export function check(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new CliError(`bad ${what}: ${pyRepr(value)}`)
  return value
}

function stateDir(ctx: Ctx): string {
  if (ctx.config.state === null) throw new CliError(STATE_REQUIRED)
  return ctx.config.state
}

/** <state>/<run>, created. */
export function runDir(ctx: Ctx, run: unknown): string {
  const d = join(stateDir(ctx), check(run, NAME_RE, 'run id'))
  mkdirSync(d, { recursive: true })
  return d
}

/** <state>/<run>/lanes/<lane>, created. */
export function laneDir(ctx: Ctx, run: unknown, lane: unknown): string {
  const slug = check(lane, SLUG_RE, 'lane slug')
  const d = join(runDir(ctx, run), 'lanes', slug)
  mkdirSync(d, { recursive: true })
  return d
}

/**
 * <state>/<run>/lanes/<lane>/scratch/<name>, created: one agent's temporary files (the prompts name
 * it, SCRATCH_DIR in src/engine/context.ts). Removed with the lane's worktrees.
 */
export function scratchDir(ctx: Ctx, run: unknown, lane: unknown, name: string): string {
  const d = join(laneDir(ctx, run, lane), 'scratch', name)
  mkdirSync(d, { recursive: true })
  return d
}

export function stopRequested(ctx: Ctx, run: unknown): boolean {
  return exists(join(runDir(ctx, run), 'STOP'))
}

/** Print a command's result. */
export function out(ctx: Ctx, obj: unknown): void {
  let o = obj
  if (ctx.stopRun && o !== null && typeof o === 'object' && !Array.isArray(o) && !Object.hasOwn(o, 'stop')
    && stopRequested(ctx, ctx.stopRun)) {
    o = { ...o, stop: true }
  }
  ctx.io.stdout(`${pyJson(o)}\n`)
}
