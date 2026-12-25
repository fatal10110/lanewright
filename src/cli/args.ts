// The command line: a subcommand table and a parser with argparse's behavior where agents and
// tests rely on it. `node:util` parseArgs (with `tokens`) splits each command's arguments; this
// module then applies the table: required options, int/float types, choices, store_true flags,
// `--set a=1 b=2` (argparse action="extend", nargs="+"), `--opt=value`, `-h`, and positionals mixed
// in with options (`lock --run r --owner o acquire`). Abbreviated options (`--la` for `--lane`)
// are not accepted: every option is spelled in full. Errors are UsageErrors (exit 2).
import { parseArgs } from 'node:util'
import { MAX_WAIT } from '../shared/names.ts'
import { UsageError } from './errors.ts'
import { pyFloat, pyInt, pyRepr } from './pycompat.ts'

export const PROG = 'lw'
export const BROKERS = ['helper', 'merge'] as const

/** One argument: an option (`--name`) or a positional (`name`). */
export interface ArgSpec {
  name: string
  /** Where the value goes; default: the name without dashes, `-` as `_`. */
  dest?: string
  /** Options: `string` (default), `int`, `float`, or `flag` (store_true). */
  type?: 'string' | 'int' | 'float' | 'flag'
  required?: boolean
  default?: string | number | boolean | null
  choices?: readonly string[]
  /** An option that takes one or more values and may repeat; they accumulate (extend, nargs=+). */
  extend?: boolean
  /** A positional taking every remaining positional (nargs=*). */
  rest?: boolean
  help?: string
}

export interface CommandSpec {
  name: string
  /** Adds a required `--run` first (default true). */
  run?: boolean
  args?: ArgSpec[]
  help?: string
}

export type Args = { cmd: string, state: string | null, [dest: string]: unknown }

export type Parsed = { help: string } | { args: Args }

const isOpt = (a: ArgSpec) => a.name.startsWith('--')
const destOf = (a: ArgSpec) => a.dest ?? a.name.replace(/^--/, '').replaceAll('-', '_')

// A value argparse would read as an option: starts with '-', is not '-' alone, not a negative number.
const looksLikeOption = (v: string) => v.startsWith('-') && v !== '-' && !/^-\d+$|^-\d*\.\d+$/.test(v)

/** Every action of a command, in argparse's order: `--run` first when the command has one. */
export function actions(spec: CommandSpec): ArgSpec[] {
  const run: ArgSpec[] = spec.run === false ? [] : [{ name: '--run', required: true }]
  return [...run, ...(spec.args ?? [])]
}

function metavar(a: ArgSpec): string {
  if (a.choices) return `{${a.choices.join(',')}}`
  return isOpt(a) ? destOf(a).toUpperCase() : a.name
}

function argUsage(a: ArgSpec): string {
  if (!isOpt(a)) return a.rest ? `[${metavar(a)} ...]` : metavar(a)
  const m = metavar(a)
  const body = a.type === 'flag' ? a.name : a.extend ? `${a.name} ${m} [${m} ...]` : `${a.name} ${m}`
  return a.required ? body : `[${body}]`
}

/** argparse's usage line: `[-h]`, the options in table order, then the positionals. */
export function usage(spec: CommandSpec): string {
  const acts = actions(spec)
  const ordered = [...acts.filter(isOpt), ...acts.filter((a) => !isOpt(a))]
  return `usage: ${PROG} ${spec.name} ${['[-h]', ...ordered.map(argUsage)].join(' ')}`
}

export function topUsage(commands: readonly CommandSpec[]): string {
  return `usage: ${PROG} [-h] [--state STATE] {${commands.map((c) => c.name).join(',')}} ...`
}

function commandHelp(spec: CommandSpec): string {
  const lines = [usage(spec), '']
  if (spec.help) lines.push(spec.help, '')
  lines.push('options:', '  -h, --help  show this help message and exit')
  for (const a of actions(spec)) lines.push(`  ${argUsage(a).replace(/^\[(.*)\]$/, '$1')}${a.help ? `  ${a.help}` : ''}`)
  return `${lines.join('\n')}\n`
}

function topHelp(commands: readonly CommandSpec[]): string {
  const lines = [topUsage(commands), '', 'The file mailbox and run-state CLI of lanewright. Success prints one JSON object on stdout.', '',
    'options:', '  -h, --help     show this help message and exit',
    '  --state STATE  the state dir holding profile.json and the runs (or LW_STATE)', '', 'commands:']
  for (const c of commands) lines.push(`  ${c.name}${c.help ? `  ${c.help}` : ''}`)
  return `${lines.join('\n')}\n`
}

function convert(spec: CommandSpec, a: ArgSpec, raw: string): string | number {
  const fail = (msg: string) => new UsageError(`${PROG} ${spec.name}`, usage(spec), `argument ${a.name}: ${msg}`)
  let v: string | number = raw
  if (a.type === 'int' || a.type === 'float') {
    const n = a.type === 'int' ? pyInt(raw) : pyFloat(raw)
    if (n === null) throw fail(`invalid ${a.type} value: ${pyRepr(raw)}`)
    v = n
  }
  if (a.choices && !a.choices.includes(raw)) {
    throw fail(`invalid choice: ${pyRepr(raw)} (choose from ${a.choices.map((c) => pyRepr(c)).join(', ')})`)
  }
  return v
}

/** One command's arguments (everything after the command name). */
export function parseCommand(spec: CommandSpec, argv: readonly string[]): { help: string } | { values: Record<string, unknown> } {
  const prog = `${PROG} ${spec.name}`
  const err = (msg: string) => new UsageError(prog, usage(spec), msg)
  const acts = actions(spec)
  const opts = new Map(acts.filter(isOpt).map((a) => [a.name.slice(2), a]))
  const options: Record<string, { type: 'string' | 'boolean', multiple?: boolean, short?: string }> = {
    help: { type: 'boolean', short: 'h' },
  }
  for (const [n, a] of opts) options[n] = { type: a.type === 'flag' ? 'boolean' : 'string', multiple: !!a.extend }
  const { tokens } = parseArgs({ args: [...argv], options, strict: false, allowPositionals: true, tokens: true })

  const values: Record<string, unknown> = {}
  for (const a of acts) values[destOf(a)] = a.type === 'flag' ? (a.default ?? false) : (a.default ?? null)
  const seen = new Set<string>()
  const positionals: string[] = []
  const unknown: string[] = []
  let gobble: ArgSpec | null = null
  for (const t of tokens) {
    if (t.kind === 'option-terminator') {
      gobble = null
      continue
    }
    if (t.kind === 'positional') {
      if (gobble) (values[destOf(gobble)] as unknown[]).push(convert(spec, gobble, t.value))
      else positionals.push(t.value)
      continue
    }
    gobble = null
    if (t.name === 'help' && (t.rawName === '-h' || t.rawName === '--help')) {
      if (t.inlineValue) throw err(`argument -h/--help: ignored explicit argument ${pyRepr(t.value)}`)
      return { help: commandHelp(spec) }
    }
    const a = opts.get(t.name)
    if (!a || !t.rawName.startsWith('--')) {
      unknown.push(t.inlineValue ? `${t.rawName}=${t.value}` : t.rawName)
      continue
    }
    seen.add(a.name)
    if (a.type === 'flag') {
      if (t.inlineValue) throw err(`argument ${a.name}: ignored explicit argument ${pyRepr(t.value)}`)
      values[destOf(a)] = true
      continue
    }
    if (t.value === undefined || (!t.inlineValue && looksLikeOption(t.value))) {
      throw err(`argument ${a.name}: expected ${a.extend ? 'at least one argument' : 'one argument'}`)
    }
    const v = convert(spec, a, t.value)
    if (a.extend) {
      const list = (values[destOf(a)] ??= []) as unknown[]
      list.push(v)
      if (!t.inlineValue) gobble = a
    } else {
      values[destOf(a)] = v
    }
  }

  const missing: string[] = []
  let i = 0
  for (const a of acts) {
    if (isOpt(a)) {
      if (a.required && !seen.has(a.name)) missing.push(a.name)
    } else if (a.rest) {
      values[destOf(a)] = positionals.slice(i).map((p) => convert(spec, a, p))
      i = positionals.length
    } else if (i < positionals.length) {
      values[destOf(a)] = convert(spec, a, positionals[i++]!)
    } else {
      missing.push(a.name)
    }
  }
  if (missing.length) throw err(`the following arguments are required: ${missing.join(', ')}`)
  const extra = [...unknown, ...positionals.slice(i)]
  if (extra.length) throw err(`unrecognized arguments: ${extra.join(' ')}`)
  return { values }
}

/** The whole command line: global options, the command, its arguments. */
export function parseCli(argv: readonly string[], commands: readonly CommandSpec[], envState: string | null): Parsed {
  const err = (msg: string) => new UsageError(PROG, topUsage(commands), msg)
  let state = envState
  let i = 0
  for (; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '-h' || a === '--help') return { help: topHelp(commands) }
    if (a === '--state') {
      const v = argv[i + 1]
      if (v === undefined || looksLikeOption(v)) throw err('argument --state: expected one argument')
      state = v
      i++
    } else if (a.startsWith('--state=')) {
      state = a.slice('--state='.length)
    } else if (a.startsWith('-') && a !== '-') {
      throw err(`unrecognized arguments: ${a}`)
    } else {
      break
    }
  }
  const name = argv[i]
  if (name === undefined) throw err('the following arguments are required: cmd')
  const spec = commands.find((c) => c.name === name)
  if (!spec) throw err(`argument cmd: invalid choice: ${pyRepr(name)} (choose from ${commands.map((c) => pyRepr(c.name)).join(', ')})`)
  const r = parseCommand(spec, argv.slice(i + 1))
  if ('help' in r) return r
  return { args: { ...r.values, cmd: name, state: state || null } }
}

const wait = (dflt: number = MAX_WAIT): ArgSpec => ({ name: '--wait', type: 'float', default: dflt })
const lane: ArgSpec = { name: '--lane', required: true }
const epoch: ArgSpec = { name: '--epoch', default: '1' }

/** Every command of the CLI with its arguments (the old Python CLI: main). */
export const COMMANDS: readonly CommandSpec[] = [
  { name: 'send', help: 'put a message in a lane box', args: [lane, { name: '--box', required: true }, { name: '--kind', required: true },
    { name: '--data', help: 'JSON object, or - for stdin' },
    { name: '--set', extend: true, help: 'also update lane state: key=value [key=value ...]' },
    { name: '--once', type: 'flag', help: "send nothing if the box's newest message is already of this kind" }] },
  { name: 'recv', help: 'read new messages from a lane box', args: [lane, { name: '--box', required: true },
    { name: '--after', type: 'int', help: 'explicit seq; omit to consume from the box cursor' },
    { name: '--peek', type: 'flag', help: 'read from the cursor without advancing it; notes are left out, except those sent with --wake' }, wait(0)] },
  { name: 'note', help: "send an operator note to a lane's implementation and review agents (scope and facts; read at their next recv, and before the next ready)", args: [lane,
    { name: '--text', help: 'the note' }, { name: '--file', help: 'a file holding the note' },
    { name: '--wake', type: 'flag', help: 'if only a watcher holds the lane (after a checkpoint past the first push), start a fresh implementation agent to read the note' }] },
  { name: 'drain', help: 'discard unread messages of a lane box', args: [lane, { name: '--box', required: true },
    { name: '--kinds', help: 'comma-separated kinds to discard; default all' },
    { name: '--history', type: 'flag', help: 'also retire messages of these kinds already read' }] },
  { name: 'state', help: "read or update a lane's state (--set prints touched as a count, plus outside_touches)", args: [lane, { name: '--set', extend: true, help: 'key=value [key=value ...]' }] },
  { name: 'status', help: "every lane's state of a run" },
  { name: 'metrics', run: false, help: "report what a run's agents cost, per role, lane and model, from the agent transcripts (read-only)", args: [
    { name: '--run', dest: 'report_run', required: true },
    { name: '--transcripts', required: true, help: 'a directory holding the agents\' transcripts (agent-*.jsonl and agent-*.meta.json), searched recursively' },
    { name: '--compare', help: 'a second run to report beside the first, with the differences' },
    { name: '--compare-transcripts', help: "the second run's transcripts, when not in --transcripts" },
    { name: '--gap', type: 'float', default: 300, help: 'seconds between two responses above which the later one follows a wait' },
    { name: '--w-input', type: 'float', default: 1, help: 'weight of an input token' },
    { name: '--w-cache-read', type: 'float', default: 0.1, help: 'weight of a cache read token (a token weight for the weighted count, not a price; prices come from the profile pricing)' },
    { name: '--w-cache-write', type: 'float', default: 1.25, help: 'weight of a 5-minute cache write token' },
    { name: '--w-cache-write-1h', type: 'float', default: 2, help: 'weight of a 1-hour cache write token' },
    { name: '--w-output', type: 'float', default: 5, help: 'weight of an output token' }] },
  { name: 'plan', help: 'add lanes to a running dependency-graph run', args: [{ name: 'action', choices: ['add'] },
    { name: 'file', help: 'a JSON file: a list of lanes, or {"lanes": [...]}' }] },
  { name: 'watch', help: 'wait for the next change of a run (a lane ended, its first PR, a PR with a merge conflict, a head with no run of a required check (missing CI), a wait on a holder, a merge agent that did not answer, a red base, added lanes no worker is left to claim, the run end)', args: [wait()] },
  { name: 'ask', help: 'ask a helper agent through the helper broker', args: [
    { name: '--from', dest: 'sender', required: true, help: '<lane>/<role>' }, { name: '--type', required: true },
    { name: '--question', required: true, help: 'text, or - for stdin' }, { name: '--worktree' }, wait(), { name: '--nowait', type: 'flag' }] },
  { name: 'answer-wait', help: 'wait for the answer to an earlier ask', args: [{ name: '--id', required: true }, wait()] },
  { name: 'answer', help: 'answer a request', args: [{ name: '--id', required: true }, { name: '--text', help: 'answer text; omit or - for stdin' }] },
  { name: 'take', help: 'a broker takes the next requests and events', args: [
    { name: '--broker', choices: BROKERS, default: 'helper' }, epoch,
    { name: '--requeue', type: 'flag', help: 'first call of a broker instance: re-serve unanswered requests an earlier instance took' },
    { name: '--ack', help: 'ids (comma-separated, or -) the workflow received from the last take that returned events; other delivered ids are re-served' },
    { name: '--tracks', default: '' }, wait(),
    { name: '--requeue-ids', help: 'ids this workflow received but could not answer: put them back to be served again' },
    { name: '--helpers', type: 'flag', help: 'merge broker: return "helpers": true when a helper request waits, or one a helper broker took is unanswered, and no helper broker polled in 10 minutes (the merger then starts one)' }] },
  { name: 'request', help: 'one request of the queue', args: [{ name: '--id', required: true }] },
  { name: 'lock', help: 'acquire or release a run lock', args: [{ name: 'action', choices: ['acquire', 'release'] },
    { name: '--name', default: 'merge' }, { name: '--owner', required: true }, wait(),
    { name: '--stale-min', type: 'float', default: 180 }, { name: '--force', type: 'flag' }] },
  { name: 'barrier', help: 'wait for every track at the end of a wave', args: [epoch, { name: '--wave', required: true },
    { name: '--track', required: true }, { name: '--tracks', required: true }, wait()] },
  { name: 'finish-track', help: 'mark a track finished', args: [epoch, { name: '--track', required: true }] },
  { name: 'stop', help: 'ask a run to stop', args: [
    { name: '--drain', type: 'flag', help: 'let lanes under way finish; a lane without a worktree refuses to start' }] },
  { name: 'resume', help: 'clear a stop request' },
  { name: 'recover', help: 'after the workflows died: clear the stop, pick the next epoch and print the Workflow launches to start (the CLI cannot start Workflows)', args: [
    { name: '--epoch', help: 'the epoch to launch with (default: one more than the highest epoch the run used)' },
    { name: '--workers', help: 'graph plan: comma-separated worker names (default: the workers that claimed lanes)' },
    { name: '--force', type: 'flag', help: 'recover although a broker looks alive (its alive marker is under an hour old and from this boot); also for workflows your session reported stopped after a restart' }] },
  { name: 'engine', help: "write a copy of the engine with the run's plan and the resolved profile baked in, and print the Workflow launches for it", args: [
    { name: '--out', required: true, help: 'the file to write (the session scratchpad: the Workflow tool refuses a script inside the plugin)' },
    { name: '--epoch', help: 'the epoch to launch with (default: one more than the highest epoch the run used)' },
    { name: '--workers', help: 'graph plan: comma-separated worker names (default: the workers that claimed lanes)' }] },
  { name: 'retire', help: 'record that a broker ended on its own (e.g. at its Workflow\'s agent limit); lw status shows it until the broker is relaunched', args: [
    { name: '--broker', choices: BROKERS, required: true }, { name: '--reason', required: true }] },
  { name: 'worktree', help: "create, reuse or remove a lane's worktree", args: [lane,
    { name: '--branch', help: "the lane's branch (default: the one in its state, else the profile's branch template)" },
    { name: '--review', type: 'flag', help: 'the detached review worktree, moved to origin/<branch>' }, { name: '--remove', type: 'flag', help: 'remove the worktree; without --review also the lane\'s review and gate worktrees and the local branch' }] },
  { name: 'exec', help: "run a profile executor in a lane's worktree: its output goes to a log, a capped tail is printed", args: [lane,
    { name: '--executor', required: true, help: "a name of the profile's executors" },
    { name: '--mode', required: true, help: "one of the executor's modes (default write, read)" },
    { name: '--task-file', required: true, help: 'the file that tells the executor what to do' }] },
  { name: 'job', help: "run a long command detached in a lane's worktree (start), and wait for it in short waits (wait)", args: [
    { name: 'action', choices: ['start', 'wait'] },
    { name: '--lane', help: 'start: the lane' },
    { name: '--review', type: 'flag', help: "start: run it in the lane's review worktree" },
    { name: '--id', help: 'wait: the id job start printed' },
    { name: '--wait', type: 'float', help: 'wait: at most this many seconds (default 270)' },
    { name: 'command', rest: true }] },
  { name: 'pr-state', run: false, help: "a PR's compact state", args: [{ name: '--pr', required: true, type: 'int' }] },
  { name: 'ci-wait', help: 'wait for CI on a head', args: [{ name: '--head', required: true }, wait(),
    { name: '--broker', choices: BROKERS, help: "refresh that broker's alive marker while waiting" }] },
  { name: 'gate', help: "run a lane's gates on a head", args: [lane, { name: '--head', required: true }, { name: '--pr', type: 'int' },
    { name: '--gates', required: true, help: 'comma-separated gate names from the profile, checked in order' },
    { name: '--rerun', type: 'flag', help: 'forget the finished result of local gates on this head and run them again' }, wait(),
    { name: '--early', type: 'flag', help: 'with profile earlyGates: start these local gates on the head in the background and return at once' },
    { name: '--follow', type: 'flag', help: 'internal: the background run --early starts; no deadline, ends when a newer head takes over' },
    { name: '--broker', choices: BROKERS, help: "refresh that broker's alive marker while waiting" }] },
  { name: 'touched', help: "record the paths a lane's head changed since the base", args: [lane,
    { name: '--head', required: true, help: 'the pushed head' }] },
  { name: 'head-check', help: 'did the branch move since the approval', args: [lane,
    { name: '--approved', required: true, help: 'the head the reviewer (or the owner) approved' },
    { name: '--head', help: 'the head now on the branch (or --pr)' },
    { name: '--pr', type: 'int', help: "check the head this PR has now, and print it" }] },
  { name: 'owner-approve', help: "record the owner's approval", args: [lane, { name: '--pr', type: 'int', default: 0 },
    { name: '--head', required: true }] },
  { name: 'ensure-base', help: 'create the integration branch if missing' },
  { name: 'local-merge', help: 'squash a lane branch into the local base', args: [lane, { name: '--head' }, { name: '--message' }] },
  { name: 'landed', help: "record a lane whose PR was merged outside the run, and close its issues off the default branch", args: [lane,
    { name: '--pr', type: 'int', help: "the lane's PR (default: the one in its state)" }] },
  { name: 'stopcheck', run: false, help: 'print a STOP banner (exit 3) when a path is in a stopping lane worktree',
    args: [{ name: 'paths', rest: true }] },
  { name: 'pause', run: false, help: 'sleep, keeping a broker marked alive', args: [{ name: '--secs', type: 'float', required: true },
    { name: '--run', help: "with --broker: refresh that broker's alive marker while pausing" }, { name: '--broker', choices: BROKERS }] },
  { name: 'validate', run: false, help: 'check a plan', args: [{ name: 'plan' }] },
  { name: 'graph', run: false, help: "a plan's levels, conflicts and mermaid diagram", args: [{ name: 'plan' }] },
  { name: 'claim', help: 'a worker claims the next ready lane (prev lists touched as a count, plus outside_touches)', args: [{ name: '--worker', required: true }, epoch,
    { name: '--done', help: 'lanes this worker finished since its last claim: slug=status,...' },
    { name: '--retry', help: 'comma-separated slugs to run again although their state says they ended' },
    { name: '--record-only', type: 'flag', help: 'only record --done; claim nothing' },
    { name: '--holding', help: 'lanes this worker is running (comma-separated, or -); its other open claims are offered again' },
    { name: '--base-fix', type: 'flag', help: 'claim only the base fix lane (fixesBase), beyond the lanes held for a red base; done when there is none to start' }, wait()] },
  { name: 'lane-def', help: "print a lane's entry in the run's stored plan, with its digest", args: [{ name: '--lane', required: true }] },
  { name: 'release-worker', help: "release a worker's claims", args: [{ name: '--worker', required: true }, epoch] },
  { name: 'agents', run: false, help: 'list the slim agent types, or install them into a project', args: [
    { name: '--install', type: 'flag', help: 'copy the agent types into the project (default <root>/.claude/agents)' },
    { name: '--dir', help: 'install into this directory instead' },
    { name: '--force', type: 'flag', help: 'replace installed copies that differ from the shipped ones' }] },
  { name: 'profile', run: false, help: "resolve the project's profile", args: [
    { name: '--file', default: '.lanewright/profile.json', help: "the project's profile (default .lanewright/profile.json)" },
    { name: '--write', type: 'flag', help: 'also write the resolved profile to <state>/profile.json' },
    { name: '--quiet', type: 'flag', help: 'print only ok, state and cli' }] },
]
