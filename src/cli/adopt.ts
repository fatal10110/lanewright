// Run adoption (docs/history/refactor-plan.md, "Upgrade path"): decided by evidence, not by a missing marker.
// Only the Python CLI leaves 0-byte `.lock` files in a run (its fcntl locks); this CLI's locks live
// in SQLite databases named after them (lock.ts), so it never creates one. A run with such files and no
// `<run>/.lw-runtime` marker was started by the Python CLI: it refuses only the commands that start
// new work until `lw resume` adopts it. Any other run is adopted silently.
import { join } from 'node:path'
import { NAME_RE, fullmatch } from '../shared/names.ts'
import { CliError } from './errors.ts'
import { exists, globSorted, writeAtomic } from './fsx.ts'
import type { Ctx } from './io.ts'

export const RUNTIME_MARKER = '.lw-runtime'

/** The lock files the Python CLI leaves behind in a run directory. */
const PYTHON_LOCKS = ['lanes/*/.state.lock', 'lanes/*/box/*/.seq.lock', '.claim.lock', 'locks/.*.lock']

export const pythonEraMessage = (run: string) =>
  `run started under the Python CLI: stop its workflows, then run lw resume --run ${run}`

function runPath(ctx: Ctx, run: unknown): string | null {
  if (ctx.config.state === null || !fullmatch(NAME_RE, run)) return null
  return join(ctx.config.state, run)
}

function hasPythonLocks(rd: string): boolean {
  return PYTHON_LOCKS.some((pattern) => globSorted(rd, pattern).length > 0)
}

/** Write the marker: this CLI runs the run from now on. */
export function markAdopted(rd: string): void {
  writeAtomic(join(rd, RUNTIME_MARKER), 'node\n')
}

/** A run with Python's lock files and no marker. */
export function isPythonEra(ctx: Ctx, run: unknown): boolean {
  const rd = runPath(ctx, run)
  return rd !== null && exists(rd) && !exists(join(rd, RUNTIME_MARKER)) && hasPythonLocks(rd)
}

/** Every command on an existing run: adopt it silently unless the Python CLI started it. */
export function adoptSilently(ctx: Ctx, run: unknown): void {
  const rd = runPath(ctx, run)
  if (rd === null || !exists(rd) || exists(join(rd, RUNTIME_MARKER)) || hasPythonLocks(rd)) return
  markAdopted(rd)
}

/** A command that starts new work: refused in a Python-era run (exit 1). */
export function refuseNewWork(ctx: Ctx, run: unknown): void {
  if (isPythonEra(ctx, run)) throw new CliError(pythonEraMessage(String(run)))
}
