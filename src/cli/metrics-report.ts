// `lw metrics`: a read-only report of what a run's agents cost, from the agent transcripts Claude
// Code writes (one `agent-<id>.jsonl` and `agent-<id>.meta.json` per agent), not from the run's own
// files. Per role (the agent type, `lw-<role>`), per lane and per model: agents, turns, context per
// turn, weighted tokens and their share, turns after a wait and the cache misses among them,
// thinking tokens, the back-to-back read-only single-call turns that could have been one turn
// (`batchable`, and `batchable.same_file`: those that read a file the previous turn read), and a cost when the profile prices the models (`pricing`). The model names are
// printed as the data holds them. The event log (`metrics.jsonl`, profile `metrics`) is joined when
// the run has one: weighted tokens per lane stage and review round, and the calls per command. The
// cause of each cache miss after a wait (`cache_miss_causes`) comes from the agent's own transcript.
//
// Where the time goes: minutes inside shell commands per role and lane (`command_minutes`, from the
// transcripts), minutes per lane stage (`stage_minutes`, from the event log's state lines) and the
// commands the profile names (`metricsCommands` -> `metrics_commands`, with `lw job`'s job records).
//
// A directory can hold several copies of one agent's transcript (a session's files copied elsewhere,
// e.g. under `remote-control/`): an agent is its file name, read once, from its most complete copy.
//
// What a transcript holds (checked on a real run): a response is written as one record per
// content block, each repeating the response's `message.id` and an identical `usage`; this reader
// counts a response once, by that id, at the timestamp of its first record. A response's `usage`
// covers its own tokens only: a call the model made to an advisor is listed in `usage.iterations`
// (an item whose type is not `message`, with its own model) and is not in the top-level totals, so
// those items are added under their own model. The top level `usage` of a response that called
// the advisor is the sum of its `message` iterations (the model's own requests): its context is
// taken from the last of them.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { NAME_RE, SLUG_RE, fullmatch } from '../shared/names.ts'
import { DELIVER_WRITES, HELPER_READS } from '../shared/protocol.ts'
import { TERMINAL_STATUSES } from '../shared/status.ts'
import { laneAdvisor, profileAdvisor } from '../shared/models.ts'
import type { Args } from './args.ts'
import { CliError } from './errors.ts'
import { exists, listSorted, readJson, resolvePath } from './fsx.ts'
import { out } from './io.ts'
import type { Ctx } from './io.ts'
import { readJob } from './jobstop.ts'
import { METRICS_FILE } from './metrics.ts'
import { advisorUnavailable, allStates } from './mailbox.ts'
import { planLanes, runPlan } from './plan.ts'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** The weights of the weighted token count: what one token of each kind counts as (`cacheWrite` a 5-minute cache write, `cacheWrite1h` a 1-hour one). */
export interface Weights { input: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number, output: number }

/** A model's prices per million tokens. */
export interface Rates { input: number, output: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number }

/**
 * The profile's `pricing` as rates per model name. An entry needs `input`, `output` and `cacheRead`;
 * `cacheWrite` (a 5-minute cache write) left out is 1.25 times `input`; `cacheWrite1h` (a 1-hour one)
 * left out is `cacheWrite` when that is set (an entry written before the split keeps its cost), else 2
 * times `input`. An entry that lacks a number of the first three is no rate (see `unusableRates`): a
 * cache-read price assumed from the input price would be wrong for some models.
 */
export function ratesOf(pricing: unknown): Map<string, Rates> {
  const res = new Map<string, Rates>()
  if (!isObj(pricing)) return res
  for (const [model, r] of Object.entries(pricing)) {
    if (!isObj(r) || typeof r.input !== 'number' || typeof r.output !== 'number' || typeof r.cacheRead !== 'number') continue
    const write = typeof r.cacheWrite === 'number' ? r.cacheWrite : null
    res.set(model, {
      input: r.input, output: r.output, cacheRead: r.cacheRead,
      cacheWrite: write ?? r.input * 1.25,
      cacheWrite1h: typeof r.cacheWrite1h === 'number' ? r.cacheWrite1h : write ?? r.input * 2,
    })
  }
  return res
}

/** The models of a stored `pricing` that `ratesOf` drops, each with the reason. */
export function unusableRates(pricing: unknown): Map<string, string> {
  const res = new Map<string, string>()
  if (!isObj(pricing)) return res
  const ok = ratesOf(pricing)
  for (const [model, r] of Object.entries(pricing)) {
    if (ok.has(model)) continue
    const missing = ['input', 'output', 'cacheRead'].filter((k) => !isObj(r) || typeof r[k] !== 'number')
    res.set(model, `pricing entry lacks ${missing.join(', ')}; cacheRead is required, no rate is assumed for it`)
  }
  return res
}

/** What `lw profile` checks of the `pricing` field: model name to `{input, output, cacheRead[, cacheWrite][, cacheWrite1h]}`, numbers of at least 0. */
export function pricingError(pricing: unknown): string | null {
  if (pricing === null || pricing === undefined) return null
  const what = 'pricing maps a model name to its prices per million tokens: {"input": n, "output": n, "cacheRead": n} and optionally "cacheWrite" (5-minute cache write, default 1.25 times input) and "cacheWrite1h" (1-hour cache write, default "cacheWrite" when set, else 2 times input), numbers of at least 0'
  if (!isObj(pricing)) return what
  for (const r of Object.values(pricing)) {
    if (!isObj(r) || !Object.keys(r).every((k) => ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'].includes(k))) return what
    if (!['input', 'output', 'cacheRead'].every((k) => typeof r[k] === 'number')) return what
    if (!Object.values(r).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) return what
  }
  return null
}

/** What `lw profile` checks of the `metricsCommands` field: a name to a regular expression a command line is tested with. */
export function metricsCommandsError(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const what = 'metricsCommands maps a name to a regular expression tested against a command line, e.g. {"heavy": "run-heavy"}'
  if (!isObj(value)) return what
  for (const [name, pattern] of Object.entries(value)) {
    if (typeof pattern !== 'string' || pattern === '') return what
    try {
      new RegExp(pattern)
    } catch (e) {
      return `metricsCommands.${name}: ${(e as Error).message}`
    }
  }
  return null
}

/** The tokens of one request by kind; `cacheWrite` is all of the cache write, `cacheWrite1h` its 1-hour part (the rest is 5-minute). */
interface Tokens { input: number, cacheRead: number, cacheWrite: number, cacheWrite1h: number, output: number }

/** The cache write of a `usage` or an iteration. A record without the split by lifetime counts its total as 5-minute. */
function writesOf(u: Obj): { cacheWrite: number, cacheWrite1h: number } {
  const split = isObj(u.cache_creation) ? u.cache_creation : {}
  const hour = num(split.ephemeral_1h_input_tokens)
  return { cacheWrite: num(split.ephemeral_5m_input_tokens) + hour || num(u.cache_creation_input_tokens), cacheWrite1h: hour }
}

/** One iteration of a response that is not its own message: an advisor call. */
interface Extra extends Tokens { model: string }

/** One response, counted once. */
interface Resp {
  /** Seconds since the epoch (the first record of the response), or null when it has none. */
  ts: number | null
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  output: number
  thinking: number
  /** Each `message` iteration's context and cache write, in order: a response that called the advisor has several. */
  requests: Request[]
  extras: Extra[]
  /** The tool calls of the response (`tool_use` blocks of every record that carries its id). */
  calls: Call[]
}

interface Request { context: number, cacheWrite: number, cacheWrite1h: number }

/** One tool call: the tool and, for a shell tool, its command; when it was made (its record) and when its result came (seconds, null when unknown). */
interface Call { id: string, name: string, command: string | null, files: string[], at: number | null, end: number | null }

interface Agent { file: string, size: number, role: string, lane: string | null, run: string | null, responses: Resp[] }

/** Every `agent-*.jsonl` under a directory, sorted (a workflow's `journal.jsonl` is not an agent). */
function agentFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (d: string) => {
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
      if (e.isDirectory()) walk(join(d, e.name))
      else if (e.isFile() && /^agent-.+\.jsonl$/.test(e.name)) found.push(join(d, e.name))
    }
  }
  walk(dir)
  return found
}

/** The text of a user record's prompt (a string, or the text blocks of a list), '' for tool results. */
function promptText(rec: Obj): string {
  const m = rec.message
  const c = isObj(m) ? m.content : undefined
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
}

const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const OWN_HELPER_RE = new RegExp(`Helper request \\S+ from \\S+\\. ${reEscape(HELPER_READS)} \\S*?/([A-Za-z0-9][A-Za-z0-9_-]*)/requests/taken/`)
const OWN_DELIVER_RE = new RegExp(`${reEscape(DELIVER_WRITES)} \\S*?/([A-Za-z0-9][A-Za-z0-9_-]*)/answers/`)

/**
 * The run id a prompt names: the first `--run <id>` of an lw command line, except in the engine's helper and deliver prompts,
 * which name no --run of their own but a file under `<state>/<id>/` in a fixed sentence (text they
 * quote, a helper's answer or a profile's task, may carry another --run).
 */
function runOf(text: string): string | null {
  // the earlier sentence is the prompt's own: a delivered answer may quote a helper prompt
  const h = OWN_HELPER_RE.exec(text)
  const d = OWN_DELIVER_RE.exec(text)
  const own = h && d ? (h.index < d.index ? h : d) : h ?? d
  if (own) return own[1]!
  // only an lw command line counts (`--state <dir> ... --run <id>` on one line): a brief or a task may quote
  // another tool's --run (vitest)
  return /--state\s+\S+[^\n]*?--run[ =]["']?([A-Za-z0-9][A-Za-z0-9_-]*)/.exec(text)?.[1] ?? null
}

/**
 * The engine's labels that name a lane: `<prefix>:<lane>`, with `#<n>` for a later agent of the lane
 * and `:retry` for a confirmed step's second try. tests/cli/transcripts-metrics.test.ts checks this
 * list against the labels in src/engine.
 */
export const LANE_LABEL_PREFIXES = ['brief', 'drain', 'final', 'giveup', 'impl', 'implwatch', 'laneend', 'merge', 'review', 'watch']
const LANE_LABEL_RE = new RegExp(`^(?:${LANE_LABEL_PREFIXES.join('|')}):([a-z0-9][a-z0-9-]*)(?:#\\d+)?(?::retry)?$`)
/** A helper's label: `<helper name>:<lane>/<box>` (both names NAME_RE). */
const HELPER_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*:([a-z0-9][a-z0-9-]*)\/[A-Za-z0-9][A-Za-z0-9_-]*$/
/**
 * A helper answer's delivery: `deliver:<request id>`, the id `<lane>-<box>-<8 hex>`. The engine's boxes
 * are impl, review and owner; a hand-made box (lw ask takes any NAME_RE) could hold a hyphen that
 * makes the lane ambiguous, so such a delivery gets no lane.
 */
const DELIVER_LABEL_RE = /^deliver:([a-z0-9][a-z0-9-]*)-(?:impl|review|owner)-[0-9a-f]{8}$/

/**
 * The lane of an agent. A labeled agent gets one only from a lane label, a helper label or a lane's
 * delivery: every other label (claim, status, take, stop, a barrier, a probe, ...) is the run's own
 * work, never a lane's, even when its prompt names one. An agent with no label (no meta file) falls
 * back to `--lane <slug>` or `lanes/<slug>` in its prompt.
 */
function laneOf(label: string, prompt: string): string | null {
  if (label) {
    const m = LANE_LABEL_RE.exec(label) ?? HELPER_LABEL_RE.exec(label) ?? DELIVER_LABEL_RE.exec(label)
    return m && fullmatch(SLUG_RE, m[1]!) ? m[1]! : null
  }
  const p = /--lane[ =]["']?([a-z0-9][a-z0-9-]*)/.exec(prompt) ?? /lanes\/([a-z0-9][a-z0-9-]*)/.exec(prompt)
  return p ? p[1]! : null
}

/** `plugin:lw-impl` -> `impl`: the role of an agent type. */
const roleOf = (agentType: unknown): string => {
  if (typeof agentType !== 'string' || !agentType) return 'unknown'
  const t = agentType.slice(agentType.lastIndexOf(':') + 1)
  return t.startsWith('lw-') && t.length > 3 ? t.slice(3) : t
}

/**
 * Which tool calls count as read-only for `batchable` (a turn that could have been batched with the
 * one before it). The test is conservative: a call counts only when it is known to change nothing;
 * a command that writes, commits, pushes, posts or runs a program of its own never counts.
 *
 *  - Tools: `Read`, `Grep` and `Glob`. Any other tool, or a call with no name, is not read-only.
 *  - Shell tool (`Bash`): the whole command line must be read-only.
 *    - Rejected outright: a heredoc (`<<`), a command substitution (`$(`, a backtick) outside single
 *      quotes, an output redirect (`>`, `>>`) other than `2>&1` and a redirect to `/dev/null`, and
 *      `tee`. Quoted text (`rg '->' src`, `rg 'a|b'`) is not an operator.
 *    - The line is split on `&&`, `||`, `;`, `|` and newlines (a lone `&`, a background job, is rejected); the first word of every part must be one
 *      of `READ_ONLY_COMMANDS`, and the part must pass that command's own rule below.
 *    - `sed` without `-i` (or `--in-place`), `-f`/`--file`, and with no script that can write or run a
 *      program (`w`/`W`/`e` as a command, or as a flag of `s`: see `sedRunsOrWrites`); `find` without `-delete`, `-exec`, `-execdir`, `-ok`,
 *      `-fprint` or `-fls`; `rg` and `grep` without `--pre`; `git` (after `-C <dir>`) only
 *      `diff`, `log`, `show`, `status`, `rev-parse`, `ls-files`, `grep`, `blame`, `cat-file`, `merge-base`
 *      and `describe`, without `--output` and (for `grep`) without `-O` or `--open-files-in-pager`; `gh` only `api` with no field or body flag (`-f`, `-F`,
 *      `--field`, `--raw-field`, `--input`: any of them makes `gh api` a POST), no `-X`/`--method`
 *      other than GET, and not the `graphql` endpoint.
 *    - Left out on purpose: `node`, `npm`, `lw` (`recv` and `send` change the run's state), `awk`,
 *      `sort`, `echo`, `python` and every other command not listed.
 */
export const READ_ONLY_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob']
export const READ_ONLY_COMMANDS: readonly string[] = ['cd', 'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'find', 'sed', 'git', 'gh', 'pwd', 'stat', 'diff', 'jq']
const READ_ONLY_GIT: readonly string[] = ['diff', 'log', 'show', 'status', 'rev-parse', 'ls-files', 'grep', 'blame', 'cat-file', 'merge-base', 'describe']

/** A command line split into parts at the unquoted `&&`, `||`, `;`, `|` and newlines, each as its words; null when an operator makes it unsafe to judge. */
function shellParts(cmd: string): string[][] | null {
  const parts: string[][] = []
  let words: string[] = []
  let word: string | null = null
  const endWord = () => {
    if (word !== null) words.push(word)
    word = null
  }
  const endPart = () => {
    endWord()
    if (words.length > 0) parts.push(words)
    words = []
  }
  let quote: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else word += ch
      continue
    }
    if (ch === '`' || (ch === '$' && cmd[i + 1] === '(')) return null
    if (quote === '"') {
      if (ch === '"') quote = null
      else if (ch === '\\' && i + 1 < cmd.length) word += cmd[++i]
      else word += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      word ??= ''
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      word = (word ?? '') + cmd[++i]
      continue
    }
    if (ch === '<' && cmd[i + 1] === '<') return null
    if (ch === '>') {
      // `2>&1`, `>&2` and a redirect to /dev/null change nothing; every other output redirect writes
      const rest = cmd.slice(i)
      const m = /^>>?\s*\/dev\/null(?![\w/.-])/.exec(rest) ?? /^>&\d(?!\d)/.exec(rest)
      if (!m) return null
      if (word !== null && /^\d*$/.test(word)) word = null
      i += m[0].length - 1
      endWord()
      continue
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      endPart()
      i++
      continue
    }
    if (ch === '&') return null
    if (ch === '|' || ch === ';' || ch === '\n') {
      if (ch === '|' && cmd[i + 1] === '|') i++
      endPart()
      continue
    }
    if (ch === ' ' || ch === '\t') {
      endWord()
      continue
    }
    word = (word ?? '') + ch
  }
  if (quote !== null) return null
  endPart()
  return parts
}

/**
 * Whether a `sed` script argument may write a file or run a program: the `w` and `W` commands, the GNU
 * `e` command, and the `w`/`e` flags of `s`. Conservative: a script it cannot tell apart counts as
 * writing, so the batching count stays a lower bound. Regex addresses and `s` bodies are stripped
 * first, so `sed -n '/error/p'` is still read-only.
 */
function sedRunsOrWrites(script: string): boolean {
  const sCmd = /s([^\s\w\\])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1([a-zA-Z0-9]*)/g
  for (const m of script.matchAll(sCmd)) if (/[weW]/.test(m[2]!)) return true
  const bare = script.replace(sCmd, 's').replace(/\/(?:\\.|[^/\\])*\//g, '')
  return /(^|[;{}\n!\s\d$,])[wWe](?![a-zA-Z])/.test(bare)
}

function readOnlyPart(w: string[]): boolean {
  const cmd = w[0]!
  const args = w.slice(1)
  if (!READ_ONLY_COMMANDS.includes(cmd)) return false
  if (cmd === 'sed') {
    return !args.some(
      (a) => a === '--in-place' || a.startsWith('--in-place=') || a === '--file' || a.startsWith('--file=') || /^-[a-zA-Z]*[if]/.test(a) || sedRunsOrWrites(a.replace(/^--expression=/, '')),
    )
  }
  if (cmd === 'find') return !args.some((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(a))
  if (cmd === 'rg' || cmd === 'grep') return !args.some((a) => a === '--pre' || a.startsWith('--pre='))
  if (cmd === 'git') {
    let i = 0
    while (args[i] === '-C' && i + 1 < args.length) i += 2
    const sub = args[i]
    if (sub === undefined || !READ_ONLY_GIT.includes(sub)) return false
    if (args.some((a) => a === '--output' || a.startsWith('--output='))) return false
    return !(sub === 'grep' && args.some((a) => a === '--open-files-in-pager' || a.startsWith('--open-files-in-pager=') || /^-[a-zA-Z]*O/.test(a)))
  }
  if (cmd === 'gh') {
    if (args[0] !== 'api') return false
    const rest = args.slice(1)
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (['-f', '-F', '--field', '--raw-field', '--input'].includes(a) || /^-[fF]./.test(a) || /^--(field|raw-field|input)=/.test(a)) return false
      const method = a === '-X' || a === '--method' ? (rest[i + 1] ?? '') : /^-X./.test(a) ? a.slice(2) : a.startsWith('--method=') ? a.slice(9) : null
      if (method !== null && method.toUpperCase() !== 'GET') return false
    }
    return !rest.some((a) => a === 'graphql' || a.endsWith('/graphql'))
  }
  return true
}

/** Whether one tool call is read-only (see the list above): its tool name and, for `Bash`, its command line. */
export function readOnlyCall(name: string, command: string | null): boolean {
  if (READ_ONLY_TOOLS.includes(name)) return true
  if (name !== 'Bash' || command === null) return false
  const parts = shellParts(command)
  return parts !== null && parts.length > 0 && parts.every(readOnlyPart)
}

/**
 * The files one call reads, for `batchable.same_file`: the `file_path` of a tool call (not a Grep/Glob `path`, a search scope), and for
 * a shell command its path-like words (the directory after `cd`, `pushd` or `-C` and a git revision range excluded; a word with a `/` or a file extension, no option, no URL, no
 * `/dev/` path), with a leading `./` dropped. Approximate on purpose: two turns share a file only
 * when a path is equal word for word.
 */
export function filesOf(input: Obj, command: string | null): string[] {
  const out = new Set<string>()
  if (typeof input.file_path === 'string' && input.file_path !== '') out.add(input.file_path.replace(/^\.\//, ''))
  if (command !== null) {
    let skip = false
    for (const raw of command.split(/[\s;&|<>()]+/)) {
      const w = raw.replace(/^['"]+|['"]+$/g, '').replace(/^\.\//, '')
      const dir = skip
      skip = w === 'cd' || w === 'pushd' || w === '-C'
      if (dir || (/^[\w@~+/-]+\.\.\.?[\w@~+/-]*$/.test(w) && !w.includes('/../'))) continue
      if (w === '' || w.startsWith('-') || w.startsWith('/dev/') || w.includes('://') || w.includes('=')) continue
      if (/^[\w.@~+/-]+$/.test(w) && (w.includes('/') || /\.[A-Za-z][\w]*$/.test(w)) && /[A-Za-z]/.test(w)) out.add(w)
    }
  }
  return [...out]
}

/** A record's `timestamp` in seconds, or null when it has none. */
function stampOf(rec: Obj): number | null {
  const t = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) / 1000 : NaN
  return Number.isFinite(t) ? t : null
}

/** The content blocks of a record's message (none for a plain-text one). */
function blocksOf(rec: Obj): Obj[] {
  const c = isObj(rec.message) ? rec.message.content : undefined
  return Array.isArray(c) ? c.filter(isObj) : []
}

/** The `tool_use` blocks of one record. */
function callsOf(rec: Obj): Call[] {
  const found: Call[] = []
  for (const b of blocksOf(rec)) {
    if (b.type !== 'tool_use') continue
    const input = isObj(b.input) ? b.input : {}
    const command = typeof input.command === 'string' ? input.command : null
    found.push({ id: typeof b.id === 'string' ? b.id : '', name: typeof b.name === 'string' ? b.name : '', command, files: filesOf(input, command), at: stampOf(rec), end: null })
  }
  return found
}

function parseResponse(rec: Obj, ts: number | null): Resp {
  const msg = rec.message as Obj
  const u = isObj(msg.usage) ? msg.usage : {}
  const model = typeof msg.model === 'string' ? msg.model : 'unknown'
  const details = isObj(u.output_tokens_details) ? u.output_tokens_details : {}
  const extras: Extra[] = []
  const requests: Request[] = []
  if (Array.isArray(u.iterations)) {
    for (const it of u.iterations) {
      if (!isObj(it)) continue
      if (it.type === 'message') {
        const w = writesOf(it)
        requests.push({ context: num(it.input_tokens) + num(it.cache_read_input_tokens) + w.cacheWrite, ...w })
        continue
      }
      extras.push({
        model: typeof it.model === 'string' ? it.model : model,
        input: num(it.input_tokens),
        cacheRead: num(it.cache_read_input_tokens),
        ...writesOf(it),
        output: num(it.output_tokens),
      })
    }
  }
  return {
    ts, model, input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens), ...writesOf(u),
    output: num(u.output_tokens), thinking: num(details.thinking_tokens), requests, extras, calls: callsOf(rec),
  }
}

const metaFile = (file: string): string => file.replace(/\.jsonl$/, '.meta.json')

/** One agent's transcript, each response once. An unreadable file or line is skipped. */
function readAgent(file: string, metaPath: string): Agent {
  const meta = readJson(metaPath, null)
  const m = isObj(meta) ? meta : {}
  const label = typeof m.description === 'string' ? m.description : ''
  const responses: Resp[] = []
  const seen = new Map<string, Resp>()
  const prompts: string[] = []
  const results = new Map<string, number>()
  let attribution = ''
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // an unreadable transcript counts as an empty one
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let rec: unknown
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(rec)) continue
    if (!attribution && typeof rec.attributionAgent === 'string') attribution = rec.attributionAgent
    if (rec.type === 'user') {
      if (prompts.length < 5) prompts.push(promptText(rec))
      const at = stampOf(rec)
      if (at !== null) {
        for (const b of blocksOf(rec)) if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') results.set(b.tool_use_id, at)
      }
      continue
    }
    if (rec.type !== 'assistant' || !isObj(rec.message)) continue
    const id = rec.message.id ?? rec.requestId
    const first = typeof id === 'string' && id ? seen.get(id) : undefined
    if (first) {
      // the same response again (one record per content block): its tokens are counted once, its tool calls are not lost
      first.calls.push(...callsOf(rec))
      continue
    }
    const resp = parseResponse(rec, stampOf(rec))
    if (typeof id === 'string' && id) seen.set(id, resp)
    responses.push(resp)
  }
  for (const r of responses) for (const c of r.calls) c.end = results.get(c.id) ?? null
  const prompt = prompts.join('\n')
  // the meta's agentType first; a meta without one (or none) falls back to the records' attributionAgent
  const type = typeof m.agentType === 'string' && m.agentType ? m.agentType : attribution
  return { file, size: text.length, role: roleOf(type), lane: laneOf(label, prompt), run: runOf(prompt), responses }
}

/**
 * The agents of a directory, each once: the transcripts with one file name are copies of one agent's.
 * The copy with the most responses is read, of equal ones the longest (then the first found). A copy
 * without a `.meta.json` takes the one beside another copy. `copies` counts the files left out.
 */
function loadAgents(dir: string): { agents: Agent[], copies: number } {
  const byName = new Map<string, string[]>()
  const files = agentFiles(dir)
  for (const f of files) {
    const same = byName.get(basename(f))
    if (same) same.push(f)
    else byName.set(basename(f), [f])
  }
  const agents = [...byName.values()].map((same) => {
    const spare = same.map(metaFile).find(exists)
    const read = (f: string) => readAgent(f, spare === undefined || exists(metaFile(f)) ? metaFile(f) : spare)
    return same.map(read).reduce((best, c) => (c.responses.length - best.responses.length || c.size - best.size) > 0 ? c : best)
  })
  return { agents, copies: files.length - agents.length }
}

/** A command line as its parts' words; one `shellParts` will not judge (a heredoc, `$(...)`, a redirect to a file) is split roughly. */
function commandParts(cmd: string): string[][] {
  return shellParts(cmd) ?? cmd.split(/&&|\|\||[;|\n]/).map((p) => p.trim().split(/\s+/)).filter((w) => w[0] !== '')
}

/** A part's words from its program on: leading `VAR=x` assignments and the wrappers `env`, `time`, `nohup` and `timeout <n>` dropped. */
function programWords(w: string[]): string[] {
  let i = 0
  while (i < w.length) {
    if (/^[A-Za-z_]\w*=/.test(w[i]!) || ['env', 'time', 'nohup'].includes(w[i]!)) i++
    else if (w[i] === 'timeout') {
      i++
      while (w[i]?.startsWith('-')) i++
      i++
    } else break
  }
  return w.slice(i)
}

/**
 * The `lw` subcommand a command line waited on, with the word after it, or null when it is not an `lw`
 * call: every part, apart from `cd`, `echo` and output filters, runs `lw`
 * (`[node] .../lw.mjs [--state <dir>] <verb>`); of several, the last. A command that also runs
 * something else (a test run before `lw send`) is not one.
 */
function lwCall(cmd: string): { verb: string, sub: string } | null {
  let call: { verb: string, sub: string } | null = null
  for (const part of commandParts(cmd)) {
    const w = programWords(part)
    if (w.length === 0 || ['cd', 'echo', 'head', 'tail', 'jq'].includes(w[0]!)) continue
    let i = basename(w[0]!) === 'node' ? 1 : 0
    if (!/^lw(-main)?(\.mjs)?$/.test(basename(w[i] ?? ''))) return null
    i++
    while (w[i]?.startsWith('-')) i += w[i] === '--state' ? 2 : 1
    if (!/^[a-z][a-z-]*$/.test(w[i] ?? '')) return null
    call = { verb: w[i]!, sub: w[i + 1] ?? '' }
  }
  return call
}

const lwVerb = (cmd: string): string | null => lwCall(cmd)?.verb ?? null

/** The `lw` subcommands that wait for another agent, a broker, CI, a lock or time (`job wait` is apart: it waits for the project's own command). */
const WAIT_VERBS = new Set(['answer-wait', 'ask', 'barrier', 'ci-wait', 'claim', 'gate', 'lock', 'pause', 'recv', 'take', 'watch'])

/** Seconds inside shell commands, by what they waited on. */
interface CommandSecs { lwWait: number, jobWait: number, other: number }

/** Which part of `command_minutes` a shell command's time belongs to. */
function commandKind(cmd: string): keyof CommandSecs {
  const call = lwCall(cmd)
  if (call === null) return 'other'
  if (call.verb === 'job' && call.sub === 'wait') return 'jobWait'
  return WAIT_VERBS.has(call.verb) ? 'lwWait' : 'other'
}

const minutes = (secs: number) => round(secs / 60, 2)

/** Seconds covered by the intervals, overlaps counted once. */
function coveredSecs(spans: [number, number][]): number {
  let total = 0
  let until = -Infinity
  for (const [from, to] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (to <= until) continue
    total += to - Math.max(from, until)
    until = to
  }
  return total
}

/** A project command run detached by `lw job`: its command line, start and end (null: no exit code yet, or none left). */
interface JobRun { cmd: string, at: number, end: number | null }

/** The jobs of a run, from the records `lw job start` wrote under the state directory. */
function jobRuns(state: string | null, run: string): JobRun[] {
  if (state === null) return []
  const lanes = join(state, run, 'lanes')
  const found: JobRun[] = []
  for (const lane of exists(lanes) ? listSorted(lanes) : []) {
    const dir = join(lanes, lane, 'jobs')
    if (!exists(dir)) continue
    for (const name of listSorted(dir).filter((x) => x.endsWith('.json'))) {
      const job = readJob(join(dir, name))
      if (job === null || typeof job.ts !== 'number') continue
      let end: number | null = null
      try {
        end = statSync(join(dir, name.replace(/\.json$/, '.rc'))).mtimeMs / 1000
      } catch {
        // still running, or killed
      }
      found.push({ cmd: job.cmd, at: job.ts, end })
    }
  }
  return found
}

/**
 * The calls of the commands the profile names: the agents' own shell calls (never an `lw` call, whose
 * command line may quote a job's command) and the `lw job` runs. A call with no result, or a job with
 * no exit code, counts as a call and adds no time (`unfinished`).
 */
function commandReport(patterns: [string, RegExp][], agents: Agent[], jobs: JobRun[]): Obj {
  const own: { cmd: string, at: number | null, end: number | null }[] = []
  for (const a of agents) {
    for (const r of a.responses) for (const c of r.calls) if (c.command !== null && lwVerb(c.command) === null) own.push({ cmd: c.command, at: c.at, end: c.end })
  }
  return Object.fromEntries(patterns.map(([name, re]) => {
    const matched = [...own, ...jobs].filter((c) => re.test(c.cmd))
    const spans: [number, number][] = []
    for (const c of matched) if (c.at !== null && c.end !== null) spans.push([c.at, Math.max(c.at, c.end)])
    const total = spans.reduce((n, [from, to]) => n + to - from, 0)
    const covered = coveredSecs(spans)
    return [name, {
      calls: matched.length, unfinished: matched.length - spans.length,
      total_minutes: minutes(total), covered_minutes: minutes(covered), overlap_minutes: minutes(total - covered),
    }]
  }))
}

/** The patterns of a stored `metricsCommands`; an entry that is not a usable expression is left out. */
function patternsOf(value: unknown): [string, RegExp][] {
  if (!isObj(value)) return []
  return Object.entries(value).filter(([name, p]) => metricsCommandsError({ [name]: p }) === null).map(([name, p]) => [name, new RegExp(p as string)])
}

/** The short form own commands are grouped by: the first program that is not `cd` or the like, or the script an interpreter runs. */
function shortForm(cmd: string): string {
  const parts = commandParts(cmd).map(programWords).filter((w) => w.length > 0)
  const w = parts.find((p) => !['cd', 'pushd', 'echo', 'export', 'source', 'set'].includes(p[0]!)) ?? parts[0]
  if (!w) return cmd.slice(0, 80)
  const script = /^(node|python3?|bash|sh)$/.test(basename(w[0]!)) ? w.slice(1).find((a) => !a.startsWith('-') && /\/|\.\w+$/.test(a)) : undefined
  return (script ?? w[0]!).slice(0, 80)
}

/** The misses of one cause: their count, the wall time of the calls before them, the tokens written again and what that cost over reading them. */
class Miss {
  misses = 0
  waited = 0
  rewritten = 0
  cost = 0
}

/** The longest own commands the report lists. */
const LONGEST = 5

/** What `cache_miss_causes` collects over the agents. */
class Causes {
  other = 0
  unmatched = 0
  total = new Miss()
  byCmd = new Map<string, Miss>()
  own = new Miss()
  byProgram = new Map<string, Miss>()
  longest: { lane: string | null, role: string, secs: number, command: string }[] = []

  /** One miss after a wait; `call` is the tool call whose result came last before it, if any. */
  add(a: Agent, call: Call | undefined, rewritten: number, cost: number): void {
    const secs = call && call.at !== null && call.end !== null ? Math.max(0, call.end - call.at) : 0
    const at = (m: Map<string, Miss>, k: string) => {
      let g = m.get(k)
      if (!g) m.set(k, g = new Miss())
      return g
    }
    const groups = [this.total]
    if (!call) this.unmatched++
    else {
      const verb = call.command === null ? null : lwVerb(call.command)
      if (verb !== null) groups.push(at(this.byCmd, verb))
      else {
        // a tool that is not a shell is its own name
        const command = call.command ?? call.name
        groups.push(this.own, at(this.byProgram, call.command === null ? call.name : shortForm(call.command)))
        this.longest.push({ lane: a.lane, role: a.role, secs: round(secs, 1), command: command.slice(0, 80) })
      }
    }
    for (const g of groups) {
      g.misses++
      g.waited += secs
      g.rewritten += rewritten
      g.cost += cost
    }
  }

  result(priced: boolean): Obj {
    const spent = (m: Miss): Obj => ({ rewritten: m.rewritten, ...(priced ? { cost: round(m.cost, 4) } : {}) })
    const group = (m: Miss): Obj => ({ misses: m.misses, wait_secs: round(m.waited, 1), ...spent(m) })
    const groups = (m: Map<string, Miss>) => Object.fromEntries([...m.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, g]) => [k, group(g)]))
    return {
      after_wait: this.total.misses,
      other: this.other,
      unmatched: this.unmatched,
      ...spent(this.total),
      by_cmd: groups(this.byCmd),
      own_command: { ...group(this.own), by_program: groups(this.byProgram), longest: [...this.longest].sort((x, y) => y.secs - x.secs).slice(0, LONGEST) },
    }
  }
}

/** The tokens and counts of a group of agents; `row()` turns them into the printed object. */
class Tally {
  agents = 0
  turns = 0
  contextSum = 0
  contextMax = 0
  input = 0
  cacheRead = 0
  cacheWrite = 0
  cacheWrite1h = 0
  output = 0
  thinking = 0
  weighted = 0
  afterWait = 0
  cacheMisses = 0
  batchableTurns = 0
  batchableWeighted = 0
  sameFileTurns = 0
  sameFileWeighted = 0
  advisorCalls = 0
  advisorInput = 0
  advisorOutput = 0
  advisorWeighted = 0
  cost = 0
  commandSecs: CommandSecs = { lwWait: 0, jobWait: 0, other: 0 }
  models = new Set<string>()
  stage = new Map<string, number>()
  round = new Map<string, number>()
}

const weigh = (w: Weights, x: Tokens) =>
  w.input * x.input + w.cacheRead * x.cacheRead + w.cacheWrite * (x.cacheWrite - x.cacheWrite1h) + w.cacheWrite1h * x.cacheWrite1h + w.output * x.output

// prices have the same names as weights, so a cost is the weighted sum at a model's rates, per million
const costOf = (r: Rates, x: Tokens) => weigh(r, x) / 1e6

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places

/** A lane's `stage` and `round` over time, from the event log's state lines. */
type Timeline = { ts: number, stage: string, round: string }[]

interface Events {
  calls: number
  stateChanges: number
  byCmd: Map<string, { calls: number, took: number, timeouts: number }>
  lanes: Map<string, Timeline>
  /** Per lane: the seconds it spent in each stage while it was not ended. */
  stageSecs: Map<string, Map<string, number>>
  /** Per lane: when its pr was first set, when it merged, and its `pr` number. */
  marks: Map<string, { pr: number | null, prTs: number | null, mergedTs: number | null }>
  /** Per lane: its first merge request, and the first one the owner's approval queued. */
  asked: Map<string, { first: number, owner: number | null }>
}

/** When each lane first asked for its merge, from the run's request files (served ones stay in taken/). */
function mergeRequests(dir: string): Events['asked'] {
  const asked: Events['asked'] = new Map()
  for (const box of ['new', 'taken']) {
    for (const name of listSorted(join(dir, 'requests', box)).filter((x) => x.endsWith('.json'))) {
      const req = readJson(join(dir, 'requests', box, name), null)
      if (!isObj(req) || req.type !== 'merge' || typeof req.ts !== 'number' || typeof req.from !== 'string') continue
      const [lane, role] = req.from.split('/') as [string, string | undefined]
      const a = asked.get(lane) ?? { first: req.ts, owner: null }
      a.first = Math.min(a.first, req.ts)
      if (role === 'owner') a.owner = Math.min(a.owner ?? req.ts, req.ts)
      asked.set(lane, a)
    }
  }
  return asked
}

/** One state line's stage and status (those it changed). */
interface Change { ts: number, stage?: string, status?: string }

/**
 * The seconds a lane spent in each stage. A stage runs from the state line that set it to the next
 * one; no time counts while the lane is ended (a terminal status, until a resume sets another). The
 * stage still open at the end runs to `last`, the lane's last line in the log.
 */
function stageSecsOf(changes: Change[], last: number): Map<string, number> {
  const res = new Map<string, number>()
  let stage: string | null = null
  let ended = false
  let since = 0
  const count = (until: number) => {
    if (stage !== null && !ended) res.set(stage, (res.get(stage) ?? 0) + Math.max(0, until - since))
    since = until
  }
  for (const c of [...changes].sort((a, b) => a.ts - b.ts)) {
    count(c.ts)
    if (c.stage !== undefined) stage = c.stage
    if (c.status !== undefined) ended = TERMINAL_STATUSES.has(c.status)
  }
  count(last)
  return res
}

/** The run's event log, or null when it has none (profile `metrics` off). */
function readEvents(state: string | null, run: string): Events | null {
  if (state === null) return null
  const file = join(state, run, METRICS_FILE)
  if (!exists(file)) return null
  const ev: Events = { calls: 0, stateChanges: 0, byCmd: new Map(), lanes: new Map(), stageSecs: new Map(), marks: new Map(), asked: mergeRequests(join(state, run)) }
  const cur = new Map<string, { stage: string, round: string }>()
  const changes = new Map<string, Change[]>()
  const last = new Map<string, number>()
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split('\n')) {
    let rec: unknown
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(rec) || typeof rec.ts !== 'number') continue
    if (typeof rec.lane === 'string') last.set(rec.lane, Math.max(last.get(rec.lane) ?? rec.ts, rec.ts))
    if (rec.ev === 'state' && typeof rec.lane === 'string') {
      const now = cur.get(rec.lane) ?? { stage: '-', round: '-' }
      if (rec.stage !== undefined) now.stage = String(rec.stage)
      if (rec.round !== undefined) now.round = String(rec.round)
      cur.set(rec.lane, now)
      const tl = ev.lanes.get(rec.lane) ?? []
      tl.push({ ts: rec.ts, ...now })
      ev.lanes.set(rec.lane, tl)
      ev.stateChanges++
      const change: Change = { ts: rec.ts }
      if (rec.stage !== undefined) change.stage = String(rec.stage)
      if (rec.status !== undefined) change.status = String(rec.status)
      const list = changes.get(rec.lane) ?? []
      list.push(change)
      changes.set(rec.lane, list)
      const mk = ev.marks.get(rec.lane) ?? { pr: null, prTs: null, mergedTs: null }
      if (rec.pr !== undefined) {
        if (typeof rec.pr === 'number') mk.pr = rec.pr
        mk.prTs ??= rec.ts
      }
      if (rec.status === 'merged') mk.mergedTs ??= rec.ts
      ev.marks.set(rec.lane, mk)
    } else if (typeof rec.cmd === 'string') {
      const c = ev.byCmd.get(rec.cmd) ?? { calls: 0, took: 0, timeouts: 0 }
      c.calls++
      c.took += num(rec.took)
      if (rec.outcome === 'timeout') c.timeouts++
      ev.byCmd.set(rec.cmd, c)
      ev.calls++
    }
  }
  for (const tl of ev.lanes.values()) tl.sort((a, b) => a.ts - b.ts)
  for (const [lane, list] of changes) ev.stageSecs.set(lane, stageSecsOf(list, last.get(lane)!))
  return ev
}

/** A run's lanes whose profile rule asks for the advisor, and the lanes that recorded they had none. */
interface Advised { lanes: string[], unavailable: Set<string> }

/** Null without a state directory, an `advisor` rule in the profile or the run's plan. */
function advised(ctx: Ctx, run: string, rules: unknown): Advised | null {
  if (ctx.config.state === null || !profileAdvisor(rules)) return null
  const lanes = planLanes(runPlan(ctx, run)).filter(isObj).filter((l) => laneAdvisor(l, rules)).map((l) => String(l.slug))
  return lanes.length ? { lanes, unavailable: new Set(advisorUnavailable(allStates(ctx, run))) } : null
}

interface Options { weights: Weights, gap: number, rates: Map<string, Rates>, unusable: Map<string, string>, events: Events | null, advised: Advised | null, commands: [string, RegExp][], jobs: JobRun[] }

/** Minutes per stage, the lanes' seconds summed. */
function stageMinutes(lanes: Map<string, number>[]): Obj {
  const sum = new Map<string, number>()
  for (const l of lanes) for (const [k, v] of l) sum.set(k, (sum.get(k) ?? 0) + v)
  return Object.fromEntries([...sum].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, v]) => [k, minutes(v)]))
}

/** The report of one run: the agents of `agents` that belong to it. */
function report(run: string, agents: Agent[], o: Options): Obj {
  const mine = agents.filter((a) => a.run === run)
  const roles = new Map<string, Tally>()
  const lanes = new Map<string, Tally>()
  const models = new Map<string, Tally>()
  const total = new Tally()
  const unpriced = new Set<string>()
  const at = <K>(m: Map<K, Tally>, k: K) => {
    let t = m.get(k)
    if (!t) m.set(k, t = new Tally())
    return t
  }
  const priced = o.rates.size > 0 || o.unusable.size > 0
  const firstTs = new Map<string, number>()
  const causes = new Causes()
  for (const a of mine) {
    const groups = [total, at(roles, a.role)]
    if (a.lane !== null) groups.push(at(lanes, a.lane))
    for (const g of groups) g.agents++
    const timeline = a.lane !== null ? o.events?.lanes.get(a.lane) : undefined
    let prev: number | null = null
    let prevReadOnly = false
    let prevFiles: string[] = []
    let prevCalls: Call[] = []
    for (const r of a.responses) {
      // The top level `usage` of a response that called the advisor is the sum of its `message`
      // iterations, so its context is that of the last request (the response's final context), and
      // the cache-miss test looks at the first request (the one that follows the wait).
      const first = r.requests[0] ?? { context: r.input + r.cacheRead + r.cacheWrite, cacheWrite: r.cacheWrite, cacheWrite1h: r.cacheWrite1h }
      const context = r.requests.length > 0 ? r.requests[r.requests.length - 1].context : first.context
      const w = weigh(o.weights, r)
      const rate = o.rates.get(r.model)
      const cost = rate ? costOf(rate, r) : 0
      if (priced && !rate) unpriced.add(r.model)
      const waited = prev !== null && r.ts !== null && r.ts - prev > o.gap
      const miss = waited && first.cacheWrite > first.context / 2
      // a turn with exactly one read-only call right after another such turn could have been batched
      // with it: the tokens of that turn alone (not the advisor's) are what batching might save
      const readOnly = r.calls.length === 1 && readOnlyCall(r.calls[0]!.name, r.calls[0]!.command)
      const files = readOnly ? r.calls[0]!.files : []
      const batchable = readOnly && prevReadOnly
      // a batchable turn that reads a file the previous turn read: paging through one file
      const sameFile = batchable && files.some((f) => prevFiles.includes(f))
      prevReadOnly = readOnly
      prevFiles = files
      let weighted = w
      let stageKey: string | null = null
      let roundKey: string | null = null
      if (timeline && r.ts !== null) {
        let now = { stage: '-', round: '-' }
        for (const s of timeline) if (s.ts <= r.ts) now = s
        stageKey = now.stage
        roundKey = now.round
      }
      const mt = at(models, r.model)
      mt.turns++
      mt.input += r.input
      mt.cacheRead += r.cacheRead
      mt.cacheWrite += r.cacheWrite
      mt.cacheWrite1h += r.cacheWrite1h
      mt.output += r.output
      mt.weighted += w
      mt.cost += cost
      for (const x of r.extras) {
        const xw = weigh(o.weights, x)
        const xr = o.rates.get(x.model)
        if (priced && !xr) unpriced.add(x.model)
        const xc = xr ? costOf(xr, x) : 0
        weighted += xw
        const et = at(models, x.model)
        et.input += x.input
        et.cacheRead += x.cacheRead
        et.cacheWrite += x.cacheWrite
        et.cacheWrite1h += x.cacheWrite1h
        et.output += x.output
        et.weighted += xw
        et.cost += xc
        et.advisorCalls++
        for (const g of groups) {
          g.advisorCalls++
          g.advisorInput += x.input + x.cacheRead + x.cacheWrite
          g.advisorOutput += x.output
          g.advisorWeighted += xw
          g.cost += xc
        }
      }
      for (const c of r.calls) {
        if (c.command === null || c.at === null || c.end === null) continue
        const kind = commandKind(c.command)
        for (const g of groups) g.commandSecs[kind] += Math.max(0, c.end - c.at)
      }
      for (const g of groups) {
        g.turns++
        g.contextSum += context
        g.contextMax = Math.max(g.contextMax, context)
        g.input += r.input
        g.cacheRead += r.cacheRead
        g.cacheWrite += r.cacheWrite
        g.cacheWrite1h += r.cacheWrite1h
        g.output += r.output
        g.thinking += r.thinking
        g.weighted += weighted
        g.cost += cost
        if (waited) g.afterWait++
        if (miss) g.cacheMisses++
        if (batchable) {
          g.batchableTurns++
          g.batchableWeighted += w
          if (sameFile) {
            g.sameFileTurns++
            g.sameFileWeighted += w
          }
        }
        g.models.add(r.model)
      }
      if (stageKey !== null && roundKey !== null && a.lane !== null) {
        const lt = at(lanes, a.lane)
        lt.stage.set(stageKey, (lt.stage.get(stageKey) ?? 0) + weighted)
        lt.round.set(roundKey, (lt.round.get(roundKey) ?? 0) + weighted)
      }
      if (r.ts !== null && a.lane !== null) firstTs.set(a.lane, Math.min(firstTs.get(a.lane) ?? r.ts, r.ts))
      // a cache-write-heavy response that is not the agent's first: after a wait above the gap, or not
      const cold = prev !== null && first.cacheWrite > first.context / 2
      if (cold && !miss) causes.other++
      if (miss && r.ts !== null) {
        // the previous response's call whose result came last before this one: what the agent was waiting on
        let call: Call | undefined
        for (const c of prevCalls) if (c.end !== null && c.end <= r.ts && (!call || c.end >= call.end!)) call = c
        // what the miss cost: the rewritten tokens at the write price instead of the read price
        const written = { input: 0, cacheRead: 0, cacheWrite: first.cacheWrite, cacheWrite1h: first.cacheWrite1h, output: 0 }
        causes.add(a, call, first.cacheWrite, rate ? costOf(rate, written) - costOf(rate, { ...written, cacheRead: first.cacheWrite, cacheWrite: 0, cacheWrite1h: 0 }) : 0)
      }
      prevCalls = r.calls
      if (r.ts !== null) prev = r.ts
    }
  }
  const row = (t: Tally, share = true): Obj => {
    const res: Obj = {
      agents: t.agents,
      turns: t.turns,
      turns_per_agent: t.agents ? round(t.turns / t.agents, 1) : 0,
      context_per_turn: t.turns ? Math.round(t.contextSum / t.turns) : 0,
      max_context: t.contextMax,
      input: t.input,
      cache_read: t.cacheRead,
      cache_write: t.cacheWrite,
      cache_write_5m: t.cacheWrite - t.cacheWrite1h,
      cache_write_1h: t.cacheWrite1h,
      output: t.output,
      thinking: t.thinking,
      weighted: round(t.weighted, 2),
    }
    if (share) res.share = total.weighted ? round(t.weighted / total.weighted, 4) : 0
    res.after_wait = t.afterWait
    res.cache_misses = t.cacheMisses
    res.batchable = {
      turns: t.batchableTurns, weighted: round(t.batchableWeighted, 2),
      same_file: { turns: t.sameFileTurns, weighted: round(t.sameFileWeighted, 2) },
    }
    res.advisor = { calls: t.advisorCalls, input: t.advisorInput, output: t.advisorOutput, weighted: round(t.advisorWeighted, 2) }
    res.models = [...t.models].sort()
    res.command_minutes = { lw_wait: minutes(t.commandSecs.lwWait), job_wait: minutes(t.commandSecs.jobWait), other: minutes(t.commandSecs.other) }
    if (priced) {
      res.cost = round(t.cost, 4)
      if (share) res.cost_share = total.cost ? round(t.cost / total.cost, 4) : 0
    }
    return res
  }
  const sorted = <K extends string>(m: Map<K, Tally>, key: string) =>
    [...m.entries()].sort((x, y) => y[1].weighted - x[1].weighted || (x[0] < y[0] ? -1 : 1)).map(([k, t]) => ({ [key]: k, ...row(t) }))
  const laneRows = [...lanes.entries()].sort((x, y) => y[1].weighted - x[1].weighted || (x[0] < y[0] ? -1 : 1)).map(([lane, t]) => {
    const r: Obj = { lane, ...row(t) }
    // With an event log every lane carries both keys, empty when no agent of it ran under a recorded stage.
    if (o.events) {
      const mk = o.events.marks.get(lane)
      const tl = o.events.lanes.get(lane) ?? []
      const rounds = tl.reduce((m, x) => Math.max(m, Number(x.round) || 0), 0)
      const t0 = firstTs.get(lane)
      const merged = mk?.mergedTs != null
      // A lane that waited for its owner: from the approval, not from the gate check before it.
      const ask = o.events.asked.get(lane)
      const askedTs = ask ? ask.owner ?? ask.first : null
      r.merge = {
        merged,
        pr: mk?.pr ?? null,
        rounds,
        wall_secs: merged && t0 !== undefined ? round(mk!.mergedTs! - t0, 1) : null,
        pr_to_merge_secs: merged && mk!.prTs != null ? round(mk!.mergedTs! - mk!.prTs, 1) : null,
        request_to_merge_secs: merged && askedTs != null ? round(mk!.mergedTs! - askedTs, 1) : null,
      }
      r.by_stage = Object.fromEntries([...t.stage.entries()].map(([k, v]) => [k, round(v, 2)]))
      r.by_round = Object.fromEntries([...t.round.entries()].map(([k, v]) => [k, round(v, 2)]))
      r.stage_minutes = stageMinutes([o.events.stageSecs.get(lane) ?? new Map()])
    }
    return r
  })
  const modelRows = [...models.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([model, t]) => {
    const r = row(t)
    return {
      model, responses: t.turns, ...(t.advisorCalls > 0 ? { advisor_calls: t.advisorCalls } : {}), input: r.input, cache_read: r.cache_read, cache_write: r.cache_write,
      cache_write_5m: r.cache_write_5m, cache_write_1h: r.cache_write_1h, output: r.output,
      weighted: r.weighted, ...(priced ? { cost: r.cost } : {}),
    }
  })
  const res: Obj = {
    run,
    agents: mine.length,
    responses: total.turns,
    total: row(total, false),
    roles: sorted(roles, 'role'),
    lanes: laneRows,
    models: modelRows,
  }
  res.cache_miss_causes = causes.result(priced)
  if (o.commands.length > 0) res.metrics_commands = commandReport(o.commands, mine, o.jobs)
  if (o.advised) {
    // expected: the advised lanes with an implementation agent here; consulted: those whose transcripts hold a call
    const impl = mine.filter((a) => a.role === 'impl')
    const expected = o.advised.lanes.filter((l) => impl.some((a) => a.lane === l))
    const called = new Set(impl.filter((a) => a.responses.some((r) => r.extras.length > 0)).map((a) => a.lane))
    res.advisor_lanes = {
      expected: expected.length,
      consulted: expected.filter((l) => called.has(l)).length,
      unavailable: expected.filter((l) => o.advised!.unavailable.has(l)).length,
      no_consult: expected.filter((l) => !called.has(l)),
    }
  }
  if (o.events) {
    const done = laneRows.filter((l) => (l.merge as Obj).merged)
    const sum = (k: string) => done.reduce((n, l) => n + Number(l[k] ?? 0), 0)
    const rs = done.reduce((n, l) => n + Number((l.merge as Obj).rounds), 0)
    res.merge_summary = {
      merged_prs: done.length,
      rounds: rs,
      weighted_per_merged_pr: done.length ? round(sum('weighted') / done.length, 2) : null,
      ...(priced ? { cost_per_merged_pr: done.length ? round(sum('cost') / done.length, 4) : null } : {}),
      rounds_per_merged_pr: done.length ? round(rs / done.length, 2) : null,
    }
  }
  if (priced) {
    res.unpriced_models = [...unpriced].sort()
    // why each is unpriced: an entry the profile has but cannot use, or no entry at all
    res.unpriced_reasons = Object.fromEntries([...unpriced].sort().map((m) => [m, o.unusable.get(m) ?? 'no entry in pricing']))
  }
  res.share_basis = 'share is a share of weighted tokens across all models, not of cost'
  if (!priced && models.size > 1) res.pricing_hint = `the run used ${models.size} models: set pricing in the profile to get cost and cost_share per role and lane`
  if (o.events) {
    // lane-minutes summed over the lanes of the log, those without an agent here too
    res.stage_minutes = stageMinutes([...o.events.stageSecs.values()])
    res.events = {
      calls: o.events.calls,
      state_changes: o.events.stateChanges,
      by_cmd: Object.fromEntries([...o.events.byCmd.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))
        .map(([cmd, c]) => [cmd, { calls: c.calls, took: round(c.took, 1), timeouts: c.timeouts }])),
    }
  }
  return res
}

/** The differences (second minus first) of the totals and per role of two runs' reports. */
function delta(a: Obj, b: Obj): Obj {
  const pick = (r: Obj | undefined) => ({
    agents: Number(r?.agents ?? 0), turns: Number(r?.turns ?? 0), context_per_turn: Number(r?.context_per_turn ?? 0),
    weighted: Number(r?.weighted ?? 0), thinking: Number(r?.thinking ?? 0),
  })
  const diff = (x: Obj | undefined, y: Obj | undefined) => {
    const p = pick(x)
    const q = pick(y)
    return {
      agents: q.agents - p.agents, turns: q.turns - p.turns, context_per_turn: q.context_per_turn - p.context_per_turn,
      weighted: round(q.weighted - p.weighted, 2), thinking: q.thinking - p.thinking,
    }
  }
  const rolesA = new Map((a.roles as Obj[]).map((r) => [r.role as string, r]))
  const rolesB = new Map((b.roles as Obj[]).map((r) => [r.role as string, r]))
  const names = [...new Set([...rolesA.keys(), ...rolesB.keys()])].sort()
  const modelsA = new Map((a.models as Obj[]).map((r) => [r.model as string, r]))
  const modelsB = new Map((b.models as Obj[]).map((r) => [r.model as string, r]))
  const modelNames = [...new Set([...modelsA.keys(), ...modelsB.keys()])].sort()
  const mdiff = (x: Obj | undefined, y: Obj | undefined) => ({
    responses: Number(y?.responses ?? 0) - Number(x?.responses ?? 0),
    weighted: round(Number(y?.weighted ?? 0) - Number(x?.weighted ?? 0), 2),
    ...(x?.cost !== undefined || y?.cost !== undefined ? { cost: round(Number(y?.cost ?? 0) - Number(x?.cost ?? 0), 4) } : {}),
  })
  // one side of a table row: the numbers the report already holds, shares taken from it
  const side = (r: Obj | undefined, tw: number) => r === undefined ? null : {
    turns: Number(r.turns ?? r.responses ?? 0), weighted: Number(r.weighted ?? 0),
    share: r.share !== undefined ? Number(r.share) : tw ? round(Number(r.weighted ?? 0) / tw, 4) : 0,
    ...(r.cost !== undefined ? { cost: Number(r.cost) } : {}),
  }
  const tw = (r: Obj) => Number((r.total as Obj).weighted ?? 0)
  const trow = (kind: string, name: string, x: Obj | undefined, y: Obj | undefined) => {
    const p = side(x, tw(a))
    const q = side(y, tw(b))
    const n = (v: number | undefined) => v ?? 0
    return {
      kind, name, first: p, second: q,
      delta: {
        turns: n(q?.turns) - n(p?.turns), weighted: round(n(q?.weighted) - n(p?.weighted), 2), share: round(n(q?.share) - n(p?.share), 4),
        ...(p?.cost !== undefined || q?.cost !== undefined ? { cost: round(n(q?.cost) - n(p?.cost), 4) } : {}),
      },
    }
  }
  return {
    total: diff(a.total as Obj, b.total as Obj),
    roles: names.map((role) => ({ role, ...diff(rolesA.get(role), rolesB.get(role)) })),
    models: modelNames.map((model) => ({ model, ...mdiff(modelsA.get(model), modelsB.get(model)) })),
    table: [
      trow('total', 'total', a.total as Obj, b.total as Obj),
      ...names.map((n) => trow('role', n, rolesA.get(n), rolesB.get(n))),
      ...modelNames.map((n) => trow('model', n, modelsA.get(n), modelsB.get(n))),
    ],
  }
}

export async function cmdMetrics(a: Args, ctx: Ctx): Promise<void> {
  const run = String(a.report_run)
  if (!fullmatch(NAME_RE, run)) throw new CliError(`lw metrics: --run ${JSON.stringify(run)} is not a run id`)
  const compare = typeof a.compare === 'string' && a.compare ? a.compare : null
  if (compare !== null && !fullmatch(NAME_RE, compare)) throw new CliError(`lw metrics: --compare ${JSON.stringify(compare)} is not a run id`)
  const dir = resolvePath(String(a.transcripts), ctx.cwd)
  if (!exists(dir)) throw new CliError(`lw metrics: no such directory: ${dir}`)
  const weights: Weights = { input: Number(a.w_input), cacheRead: Number(a.w_cache_read), cacheWrite: Number(a.w_cache_write), cacheWrite1h: Number(a.w_cache_write_1h), output: Number(a.w_output) }
  if (Object.values(weights).some((v) => !Number.isFinite(v) || v < 0)) throw new CliError('lw metrics: the weights must be numbers of at least 0')
  const state = ctx.config.state
  const profile = state === null ? null : readJson(join(state, 'profile.json'), null)
  const pricing = isObj(profile) ? profile.pricing : null
  const rates = ratesOf(pricing)
  const unusable = unusableRates(pricing)
  const first = loadAgents(dir)
  const agents = first.agents
  const rules = isObj(profile) ? profile.laneModels : null
  const commands = patternsOf(isObj(profile) ? profile.metricsCommands : null)
  const base: Omit<Options, 'events' | 'advised' | 'jobs'> = { weights, gap: Number(a.gap), rates, unusable, commands }
  const jobs = (id: string) => (commands.length > 0 ? jobRuns(state, id) : [])
  const res = report(run, agents, { ...base, events: readEvents(state, run), advised: advised(ctx, run, rules), jobs: jobs(run) })
  res.transcripts = dir
  res.files = agents.length
  res.copies_left_out = first.copies
  res.skipped = { other_runs: agents.filter((x) => x.run !== null && x.run !== run).length, no_run: agents.filter((x) => x.run === null).length }
  res.weights = { input: weights.input, cache_read: weights.cacheRead, cache_write: weights.cacheWrite, cache_write_1h: weights.cacheWrite1h, output: weights.output }
  res.gap_secs = base.gap
  if (compare !== null) {
    const dir2 = typeof a.compare_transcripts === 'string' && a.compare_transcripts ? resolvePath(a.compare_transcripts, ctx.cwd) : dir
    if (!exists(dir2)) throw new CliError(`lw metrics: no such directory: ${dir2}`)
    const other = dir2 === dir ? first : loadAgents(dir2)
    const second = report(compare, other.agents, { ...base, events: readEvents(state, compare), advised: advised(ctx, compare, rules), jobs: jobs(compare) })
    res.compare = { ...second, copies_left_out: other.copies, delta: delta(res, second) }
  }
  out(ctx, res)
}
