// Lane statuses. The sets differ on purpose, so each keeps its own name: FINAL holds `stopped`,
// DONE_BEFORE does not, and the CLI's FINISHED leaves `stopped` out too (a relaunch resumes a
// stopped lane). Shared by the CLI and the engine: no Node APIs here.

/** A lane status a lane can end a run with (the old Python CLI: TERMINAL_STATUSES). */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'skipped', 'stopped',
  'awaiting_owner', 'ready',
])

/** A dep in one of these has landed: its dependents may start. */
export const SATISFIED: ReadonlySet<string> = new Set(['merged', 'no_change'])

/** A dep in one of these never lands in this run: its dependents are skipped. */
export const DEAD: ReadonlySet<string> = new Set(['blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'skipped'])

/** A dep waiting for its owner (awaiting_owner) or left open (ready): its dependents stay pending for a relaunch. */
export const WAITING: ReadonlySet<string> = new Set(['awaiting_owner', 'ready'])

/** Lanes no worker picks up again in this run (CLI claims). A stopped lane is not finished. */
export const FINISHED: ReadonlySet<string> = new Set([...[...TERMINAL_STATUSES].filter((s) => s !== 'stopped'), ...WAITING])

/** Engine: a lane whose saved status is one of these is not resumed (no `stopped`: a stopped lane resumes). */
export const DONE_BEFORE: readonly string[] = [
  'merged', 'no_change', 'blocked', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'skipped', 'awaiting_owner', 'ready',
]

/** Engine: a lane result that ends the lane's agents (with `stopped`). */
export const FINAL: readonly string[] = [
  'merged', 'unresolved', 'stalled', 'merge_blocked', 'failed', 'stopped', 'no_change', 'blocked', 'awaiting_owner', 'ready',
]
