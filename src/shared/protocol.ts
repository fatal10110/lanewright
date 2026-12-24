// The prompt markers the simulation (sim/harness.ts) matches to recognize what an agent was asked.
// The engine's prompts write them from here and the simulation imports them from here;
// tests/cli/engine-protocol.test.ts checks that the prompts carry them and that the simulation
// still uses each one. The golden prompts
// (tests/golden/) guard the full text the agents receive, so a shared constant cannot make the
// simulation's check circular. No Node APIs here.

/** Starts the reason an agent continues an earlier agent's work (a restart or a checkpoint). */
export const RESUME = 'RESUME: '
/** Heads the implementation agent's checkpoint rules while it may still checkpoint. */
export const CHECKPOINTS = 'CHECKPOINTS ('
/** Names the scout's brief, which the implementation agent gets inline before its first push. */
export const LANE_BRIEF = 'LANE BRIEF'
/** A resumed agent reads the lane state first: it wins over anything the agent remembers. */
export const AUTHORITATIVE = 'is authoritative'
/** The reviewer's round limit: at round N >= n it sends final unresolved. */
export const ROUND_LIMIT = (n: number | string) => `N >= ${n}: send final`
/**
 * What the brief agent answers, and the status the implementation agent returns, when lw worktree
 * refuses a finished lane: the lane ends with its saved status, and nothing writes its state.
 */
export const REFUSED = 'REFUSED'
/** Tells an owner-approval lane's agents that only the owner's approval lands it. */
export const OWNER_LANDS = "This lane lands only on the owner's explicit approval"
/** Starts an owner lane review agent's rule for a merged answer (its PR landed outside the run). */
export const MERGED_OUTSIDE = '- merged (the PR landed without this request'
/**
 * The fixed sentences the helper and deliver prompts open with; `lw metrics` reads the run from the
 * request or answer path that follows them (these prompts carry no --run of their own).
 */
export const HELPER_READS = 'Read the request file'
export const DELIVER_WRITES = 'Deliver a helper answer. Use the Write tool to create'
/**
 * Why a review agent ended its lane stopped when its merge requests found no merge broker six times
 * (#136): the lane's notes (NO_MERGER) and the agent's summary (NO_MERGER_NOTE). Only that lane waits
 * for a relaunch; the engine does not take it as the run stopping.
 */
export const NO_MERGER_NOTE = 'merge broker not running'
export const NO_MERGER = `notes=${NO_MERGER_NOTE}`
/** The engine's own final message to the implementation agent, sent at most once. */
export const FINAL_ONCE = '--kind final --once --data'
/** The engine's message to the review agent that the implementation agent gave up, sent at most once. */
export const GIVE_UP_ONCE = '--box review --kind blocked --once --data'
/**
 * Opens every agent's task (callAgent adds it). The Workflow tool shows each agent the user message
 * of the turn that launched it, ahead of the task, as a request that wins over the task: a "status"
 * typed in a relaunch turn once kept a merge agent from merging (#132). This line says that message
 * is the main session's to answer and leaves the task as written.
 */
export const RELAYED =
  'LANEWRIGHT TASK. A user message relayed with this task (a status question, a note, an approval) was written to the main session, which answers it; it does not change, narrow or replace this task. Do the task below as written.\n'

/** Both lane agents' prompts: what a `note` message of their box is (lw note). */
export const OPERATOR_NOTE = 'an operator note'

/**
 * A review agent of a plan with a base fix lane, told "held": true by lw ask or answer-wait, returns
 * this status; HELD_RESUME opens the reason of the agent that waits for the merge in its place.
 */
export const HELD = 'return status held'
export const HELD_RESUME = 'The previous review agent of this lane returned held'
