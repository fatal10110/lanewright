// `lw exec`: run one of the profile's executors (an external tool a lane's agent delegates work to)
// in the lane's worktree. The tool's whole output goes to a log in the lane's directory; the agent
// gets one JSON object with a capped tail, so a long transcript never fills its context. The
// profile names the tool; nothing here knows what it is.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SLUG_RE, laneWorktreeName } from '../shared/names.ts'
import { EXECUTOR_MAX_MIN, EXECUTOR_MODES } from '../shared/models.ts'
import type { Args } from './args.ts'
import { exists } from './fsx.ts'
import { git, runBase, worktreesRoot } from './git.ts'
import { check, laneDir, runDir, stopRequested, out } from './io.ts'
import type { Ctx } from './io.ts'
import { awaitExit, killSession, shellQuote, spawnDetached } from './proc.ts'
import { pyIn, pyStrip } from './pycompat.ts'

/** The tail printed: at most this many lines and bytes. */
const TAIL_LINES = 40
const TAIL_BYTES = 4096
/** The variables a child always gets when the parent has them; anything else only if the executor lists it. */
const BASE_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TZ',
  // How a tool reaches the network and trusts its certificates (no credentials of their own).
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
]

const refuse = (ctx: Ctx, lane: string, error: string, more: Record<string, unknown> = {}): number => {
  out(ctx, { ok: false, refused: true, lane, error, ...more })
  return 1
}

/** Terminal escape sequences and control characters (not newline or tab): JSON spells each of them out in 6 bytes. */
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g

/** The last TAIL_LINES lines of a file, at most TAIL_BYTES bytes of them, without control characters. */
export function logTail(file: string): string {
  const fd = openSync(file, 'r')
  let text: string
  let cut: boolean
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    cut = size > len
    // A cut inside the file may land inside a character: skip its continuation bytes.
    let start = 0
    if (cut) while (start < len && (buf[start]! & 0xc0) === 0x80) start++
    text = buf.toString('utf8', start)
  } finally {
    closeSync(fd)
  }
  text = text.replace(ANSI_RE, '').replace(CONTROL_RE, '').replace(/\n+$/, '')
  // The first line of a cut is partial: drop it, unless it is the only line (then keep the bytes).
  if (cut && text.includes('\n')) text = text.slice(text.indexOf('\n') + 1)
  let tail = text.split('\n').slice(-TAIL_LINES).join('\n')
  while (Buffer.byteLength(tail) > TAIL_BYTES) tail = tail.slice(1)
  return tail
}

interface Call {
  n: number
  executor: string
}

function callsOf(dir: string): Call[] {
  const calls: Call[] = []
  for (const f of readdirSync(dir)) {
    const m = /^(\d+)\.json$/.exec(f)
    if (!m) continue
    try {
      const meta = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { executor?: unknown }
      calls.push({ n: Number(m[1]), executor: String(meta.executor) })
    } catch {
      // being written by a call that has just reserved it: it counts once it holds its executor
    }
  }
  return calls
}

/** The next free call number of the lane, reserved by creating its record (exclusively). */
function reserve(dir: string, executor: string, mode: string): number {
  for (;;) {
    let max = 0
    for (const f of readdirSync(dir)) {
      const m = /^(\d+)\.(json|log)$/.exec(f)
      if (m) max = Math.max(max, Number(m[1]))
    }
    const n = max + 1
    try {
      writeFileSync(join(dir, `${n}.json`), JSON.stringify({ executor, mode }), { flag: 'wx' })
      return n
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

/**
 * Run an executor's `run` template (`bash -c`) in the lane's worktree. Refuses, starting nothing, an
 * unknown executor or mode, a task file that is missing, a lane without a worktree, a call past the
 * executor's `perLane` and a stopping run. The child gets the executor's `env` names plus a small
 * base environment, its own process group, and `timeoutMin` (default and most: 9) to finish.
 */
export async function cmdExec(a: Args, ctx: Ctx): Promise<number> {
  const slug = check(a.lane, SLUG_RE, 'lane slug')
  const name = String(a.executor)
  const mode = String(a.mode)
  ctx.config.needRepo()
  if (stopRequested(ctx, a.run)) return refuse(ctx, slug, `run ${String(a.run)} is stopping: start no executor call`)
  const known = Object.hasOwn(ctx.config.executors, name) ? ctx.config.executors[name] : undefined
  if (known === null || typeof known !== 'object' || typeof (known as { run?: unknown }).run !== 'string') {
    return refuse(ctx, slug, `unknown executor ${JSON.stringify(name)}`, { executors: Object.keys(ctx.config.executors) })
  }
  const ex = known as { run: string, modes?: string[], perLane?: number, timeoutMin?: number, env?: string[] }
  const modes: readonly string[] = ex.modes ?? EXECUTOR_MODES
  if (!pyIn(mode, modes)) return refuse(ctx, slug, `executor ${name} has no mode ${JSON.stringify(mode)}`, { modes })
  const taskFile = resolve(ctx.cwd, String(a.task_file))
  if (!exists(taskFile)) return refuse(ctx, slug, `task file ${taskFile} does not exist`)
  const worktree = join(worktreesRoot(ctx), laneWorktreeName(slug))
  if (!exists(join(worktree, '.git'))) return refuse(ctx, slug, `lane ${slug} has no worktree at ${worktree}: run lw worktree first`)
  const limit = typeof ex.perLane === 'number' ? ex.perLane : null
  const lane = laneDir(ctx, a.run, slug)
  const dir = join(lane, 'exec')
  mkdirSync(dir, { recursive: true })
  const used = () => callsOf(dir).filter((c) => c.executor === name)
  if (limit !== null && used().length >= limit) {
    return refuse(ctx, slug, `executor ${name} is at its limit of ${limit} call(s) for lane ${slug}: do the rest yourself`, { calls: used().length, limit })
  }
  const n = reserve(dir, name, mode)
  // Two calls that both saw room: the later number gives way.
  const calls = used().filter((c) => c.n <= n).length
  if (limit !== null && calls > limit) {
    unlinkSync(join(dir, `${n}.json`))
    return refuse(ctx, slug, `executor ${name} is at its limit of ${limit} call(s) for lane ${slug}: do the rest yourself`, { calls: calls - 1, limit })
  }

  const fill: Record<string, string> = {
    ...Object.fromEntries(Object.entries(ctx.config.paths).map(([k, v]) => [k, shellQuote(String(v))])),
    root: shellQuote(String(ctx.config.repo)), repo: String(ctx.config.ghRepo), base: shellQuote(String(runBase(ctx, a.run))),
    worktrees: shellQuote(String(ctx.config.worktrees)), state: shellQuote(String(ctx.config.state)), run: shellQuote(String(a.run)),
    rundir: shellQuote(runDir(ctx, a.run)), lw: `node ${shellQuote(ctx.cliPath)} --state ${shellQuote(String(ctx.config.state))}`,
    tools: shellQuote(ctx.config.toolsDir),
    mode: shellQuote(mode), task_file: shellQuote(taskFile), worktree: shellQuote(worktree), lane_dir: shellQuote(lane),
  }
  const script = ex.run.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (Object.hasOwn(fill, k) ? fill[k]! : m))
  const env: NodeJS.ProcessEnv = {}
  for (const k of [...BASE_ENV, ...(ex.env ?? [])]) if (ctx.env[k] !== undefined) env[k] = ctx.env[k]
  const log = join(dir, `${n}.log`)
  const minutes = typeof ex.timeoutMin === 'number' && ex.timeoutMin > 0 ? Math.min(ex.timeoutMin, EXECUTOR_MAX_MIN) : EXECUTOR_MAX_MIN

  const t0 = performance.now()
  const child = spawnDetached(script, { cwd: worktree, logFile: log, env })
  await awaitExit(child, minutes * 60_000)
  const timedOut = !child.done()
  // Whatever the child left running in its session (a backgrounded command) goes with it, however it ended.
  await killSession(child.pid)
  if (timedOut) await awaitExit(child, 5000)
  const secs = Math.round((performance.now() - t0) / 100) / 10
  const exit = child.child.exitCode
  const signal = child.child.signalCode
  const changed = git(['-C', worktree, 'status', '--porcelain'], { check: false }).stdout.split('\n').filter((l) => pyStrip(l) !== '').length
  out(ctx, { ok: exit === 0 && !timedOut, exit, signal, timed_out: timedOut, secs, log, tail: logTail(log), changed, calls, limit })
  return 0
}
