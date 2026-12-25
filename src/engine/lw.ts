// Command builders: every lw command line a prompt hands to an agent. A builder writes the options
// in a fixed order (the agents copy the lines, and the simulation and the goldens match them), and
// tests/cli/engine-lw.test.ts parses what each builder produces with the CLI's own argument table.
// A value is inserted as given: a caller quotes a value with spaces itself, and passes placeholders
// such as `<head>` where the agent fills in the value.
import { sq, type RunConfig } from './context.ts'

type Base = Pick<RunConfig, 'MB' | 'RUN'>
type Val = string | number | boolean | null | undefined | readonly string[]

// `--name value` in the order given; camelCase names become kebab-case. true is a bare flag; false,
// null and undefined leave the option out; a list is comma-joined, except `set`, which repeats.
function line(c: Base, verb: string, opts: Record<string, Val>, run = true): string {
  const parts = [c.MB, verb]
  if (run) parts.push('--run', c.RUN)
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined || v === null || v === false) continue
    const flag = '--' + k.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase())
    if (v === true) parts.push(flag)
    else if (k === 'set') for (const s of v as readonly string[]) parts.push(flag, s)
    else parts.push(flag, Array.isArray(v) ? v.join(',') : String(v))
  }
  return parts.join(' ')
}

/** The JSON `--data` of a message, single-quoted for the shell (sq keeps single quotes out). */
export const jsonArg = (data: any) => `'${sq(data)}'`

export const lw = {
  stop: (c: Base) => line(c, 'stop', {}),
  // reason: free text, single-quoted here for the shell.
  retire: (c: Base, o: { broker: string, reason: string }) => line(c, 'retire', { broker: o.broker, reason: `'${o.reason.replace(/'/g, "'\\''")}'` }),
  status: (c: Base) => line(c, 'status', {}),
  state: (c: Base, o: { lane: string, set?: readonly string[] }) => line(c, 'state', { lane: o.lane, set: o.set }),
  // data: an object (quoted with jsonArg) or a placeholder written as given.
  send: (c: Base, o: { lane: string, box: string, kind: string, once?: boolean, data: any, set?: readonly string[] }) =>
    line(c, 'send', { lane: o.lane, box: o.box, kind: o.kind, once: o.once, data: typeof o.data === 'string' ? o.data : jsonArg(o.data), set: o.set }),
  recv: (c: Base, o: { lane: string, box: string, peek?: boolean, wait: number }) => line(c, 'recv', { lane: o.lane, box: o.box, peek: o.peek, wait: o.wait }),
  drain: (c: Base, o: { lane: string, box: string, kinds: readonly string[], history?: boolean }) =>
    line(c, 'drain', { lane: o.lane, box: o.box, kinds: o.kinds, history: o.history }),
  ask: (c: Base, o: { from: string, type: string, worktree?: string, question: string, wait?: number }) =>
    line(c, 'ask', { from: o.from, type: o.type, worktree: o.worktree, question: o.question, wait: o.wait }),
  answerWait: (c: Base, o: { id: string, wait: number }) => line(c, 'answer-wait', { id: o.id, wait: o.wait }),
  answer: (c: Base, o: { id: string, text: string }) => line(c, 'answer', { id: o.id, text: o.text }),
  take: (c: Base, o: { broker: string, epoch: string, tracks: readonly string[], ack?: string, requeueIds?: readonly string[], helpers?: boolean, wait: number }) =>
    line(c, 'take', { broker: o.broker, epoch: o.epoch, tracks: o.tracks, ack: o.ack, requeueIds: o.requeueIds, helpers: o.helpers, wait: o.wait }),
  barrier: (c: Base, o: { epoch: string, wave: number, track: string, tracks: readonly string[], wait: number }) =>
    line(c, 'barrier', { epoch: o.epoch, wave: o.wave, track: o.track, tracks: o.tracks, wait: o.wait }),
  finishTrack: (c: Base, o: { epoch: string, track: string }) => line(c, 'finish-track', { epoch: o.epoch, track: o.track }),
  claim: (c: Base, o: { worker: string, epoch: string, retry?: readonly string[], holding?: string, done?: readonly string[], recordOnly?: boolean, baseFix?: boolean, wait: number }) =>
    line(c, 'claim', { worker: o.worker, epoch: o.epoch, retry: o.retry, holding: o.holding, done: o.done, recordOnly: o.recordOnly, baseFix: o.baseFix, wait: o.wait }),
  laneDef: (c: Base, o: { lane: string }) => line(c, 'lane-def', { lane: o.lane }),
  releaseWorker: (c: Base, o: { worker: string, epoch: string }) => line(c, 'release-worker', { worker: o.worker, epoch: o.epoch }),
  worktree: (c: Base, o: { lane: string, branch?: string, review?: boolean, remove?: boolean }) =>
    line(c, 'worktree', { lane: o.lane, branch: o.branch, review: o.review, remove: o.remove }),
  gate: (c: Base, o: { lane: string, pr?: string | number, head: string, gates: readonly string[], broker?: string, wait?: number, early?: boolean }) =>
    line(c, 'gate', { lane: o.lane, pr: o.pr, head: o.head, gates: o.gates, broker: o.broker, wait: o.wait, early: o.early }),
  exec: (c: Base, o: { lane: string, executor: string, mode: string, taskFile: string }) =>
    line(c, 'exec', { lane: o.lane, executor: o.executor, mode: o.mode, taskFile: o.taskFile }),
  // command: the placeholder the agent fills in, after `--`; review: the job runs in the review worktree.
  jobStart: (c: Base, o: { lane: string, review?: boolean, command: string }) => `${line(c, 'job start', { lane: o.lane, review: o.review })} -- ${o.command}`,
  jobWait: (c: Base, o: { id: string, wait: number }) => line(c, 'job wait', { id: o.id, wait: o.wait }),
  touched: (c: Base, o: { lane: string, head: string }) => line(c, 'touched', { lane: o.lane, head: o.head }),
  headCheck: (c: Base, o: { lane: string, approved: string, pr: string | number }) => line(c, 'head-check', { lane: o.lane, approved: o.approved, pr: o.pr }),
  localMerge: (c: Base, o: { lane: string, head: string, message: string }) => line(c, 'local-merge', { lane: o.lane, head: o.head, message: o.message }),
  // The two commands that take no --run.
  prState: (c: Base, o: { pr: string | number }) => line(c, 'pr-state', { pr: o.pr }, false),
  pause: (c: Base, o: { secs: number }) => line(c, 'pause', { secs: o.secs }, false),
}
export type LwBuilders = typeof lw
