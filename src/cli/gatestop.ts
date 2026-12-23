// Stopping a lane's local gate checks: shared by the gate command (an older head's check) and
// `lw worktree --remove` (every check, before the gate worktree goes). Kept apart from gates.ts
// and git.ts, which import each other's helpers, so neither imports the other for it.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { asObj } from './mailbox.ts'
import { globSorted, readJson } from './fsx.ts'
import { laneDir } from './io.ts'
import type { Ctx } from './io.ts'
import { killSession, procStarted, signalable } from './proc.ts'
import { pyTruthy } from './pycompat.ts'

/**
 * Stop what is left of the check a gate .pid file names, and forget the file.
 *
 * The session is the check's as long as its leader's pid was not taken by another process: the
 * leader is gone (no one else can lead that session id), a zombie, or still the same process.
 */
export async function stopGate(pidFile: string): Promise<void> {
  const info = asObj(readJson(pidFile, {}))
  const pid = info.pid
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 1) {
    // Gone: what is left in its session is the check's; null from procStarted: a zombie, still the check's.
    const now = signalable(pid) ? procStarted(pid) : null
    if (!(now && pyTruthy(info.started) && now !== info.started)) await killSession(pid)
  }
  rmSync(pidFile, { force: true })
}

/**
 * Stop every check a gate directory has a .pid file for. Its own pid file too: a check whose
 * leader died without a result (killed alone) may have left its command running there.
 */
export async function stopGates(gatesDir: string, keepHead?: unknown): Promise<void> {
  for (const old of globSorted(gatesDir, '*.pid')) {
    if (keepHead === undefined || asObj(readJson(old, {})).head !== keepHead) await stopGate(old)
  }
}

/** The background run of `lw gate --early` (same fields as a .pid file, under a name stopGates skips). */
export const earlyDriver = (gatesDir: string): string => join(gatesDir, 'early.driver')

/** Stop every local gate check of a lane (its gate worktree is going away). */
export async function stopLaneGates(ctx: Ctx, run: unknown, lane: string): Promise<void> {
  const d = join(laneDir(ctx, run, lane), 'gates')
  // The driver first, so it starts nothing after its checks are stopped.
  await stopGate(earlyDriver(d))
  await stopGates(d)
}
