// Shared by the ported CLI scenario tests (Phase 2b, #13): the TypeScript counterpart of
// tests/_cli.py plus the setUp helpers the Python test classes share (a temp dir, git, a fake gh,
// /proc scans). The scenarios spawn the CLI as a separate process, as the Python tests do.
//
// `LW_CLI` names the command that runs the CLI (default `node cli/lw.mjs`; `LW_CLI="python3
// tests/reference/lw_py.py"` runs the same tests against the Python reference). It is split like a
// shell word list; a token naming a file relative to the repository root becomes that file's
// absolute path. `CLI_PATH` is the CLI's own file: the last such token, or, when `LW_CLI` is a
// single command found on PATH, that command; otherwise null.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TestContext } from 'node:test'

export const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
export const DEFAULT_CLI = 'node cli/lw.mjs'
export const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }

// The CLI's output is one JSON object of any shape; the scenarios index into it freely.
export type Json = any
export type Env = Record<string, string | undefined>
export type Run = { status: number | null, stdout: string, stderr: string }

/** Split a command line into words: whitespace separates, quotes and backslashes group. */
export function shellSplit(spec: string): string[] {
  const words: string[] = []
  let cur = ''
  let has = false
  let quote = ''
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i]!
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && i + 1 < spec.length) cur += spec[++i]
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (ch === '\\' && i + 1 < spec.length) {
      cur += spec[++i]
      has = true
    } else if (/\s/.test(ch)) {
      if (has) words.push(cur)
      cur = ''
      has = false
    } else {
      cur += ch
      has = true
    }
  }
  if (quote) throw new Error('LW_CLI has an unclosed quote')
  if (has) words.push(cur)
  return words
}

function fileOf(token: string): string | null {
  const path = isAbsolute(token) ? token : join(ROOT, token)
  try {
    return statSync(path).isFile() ? realpathSync(path) : null
  } catch {
    return null
  }
}

export function which(cmd: string, path = process.env.PATH ?? ''): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    const p = join(dir, cmd)
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK)
        return p
      }
    } catch { /* not here */ }
  }
  return null
}

function cliArgv(spec: string): { argv: string[], script: string | null } {
  const argv: string[] = []
  let script: string | null = null
  for (const token of shellSplit(spec)) {
    const path = fileOf(token)
    if (path === null) argv.push(token)
    else {
      argv.push(path)
      script = path
    }
  }
  if (!argv.length) throw new Error('LW_CLI is empty')
  if (script === null && argv.length === 1) {
    const found = which(argv[0]!)
    script = found ? realpathSync(found) : null
  }
  return { argv, script }
}

export const { argv: CLI_ARGV, script: CLI_PATH } = cliArgv(process.env.LW_CLI || DEFAULT_CLI)

type RunOpts = { env?: Env, input?: string, cwd?: string }

/** Run the CLI under test with `args`; returns its exit status and captured output. */
export function cliRun(args: (string | number)[], opts: RunOpts = {}): Run {
  const r = spawnSync(CLI_ARGV[0]!, [...CLI_ARGV.slice(1), ...args.map(String)], {
    encoding: 'utf8', env: opts.env as NodeJS.ProcessEnv | undefined, cwd: opts.cwd, input: opts.input ?? '', maxBuffer: 64 << 20,
  })
  if (r.error) throw r.error
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** cliRun without blocking the event loop, for a scenario that acts while the CLI waits. */
export function cliRunAsync(args: (string | number)[], opts: RunOpts = {}): Promise<Run> {
  return new Promise((done, fail) => {
    const child = spawn(CLI_ARGV[0]!, [...CLI_ARGV.slice(1), ...args.map(String)], {
      env: opts.env as NodeJS.ProcessEnv | undefined, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (t: string) => { stdout += t })
    child.stderr.setEncoding('utf8').on('data', (t: string) => { stderr += t })
    child.on('error', fail)
    child.on('close', (status) => done({ status, stdout, stderr }))
    child.stdin.end(opts.input ?? '')
  })
}

/** The parsed JSON of a run's stdout, or null when it printed nothing. */
export function parsed(r: Run): Json {
  return r.stdout.trim() ? JSON.parse(r.stdout) : null
}

export function writeJson(path: string, obj: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(obj))
}

export function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export const read = (path: string) => readFileSync(path, 'utf8')

/** One test's scratch space (a fresh temp dir, removed after the test) and its CLI environment. */
export class Case {
  readonly t: TestContext
  readonly tmp: string
  env: Env
  private readonly cleanups: (() => void)[] = []

  constructor(t: TestContext, env: Env = {}) {
    this.t = t
    this.tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-port-')))
    // Cleanups run last-in first-out after the test, like unittest's addCleanup: the temp dir goes last.
    t.after(() => {
      for (const fn of this.cleanups.reverse()) fn()
    })
    this.addCleanup(() => rmSync(this.tmp, { recursive: true, force: true }))
    this.env = { ...process.env, ...env }
  }

  addCleanup(fn: () => void) {
    this.cleanups.push(fn)
  }

  /** Run the CLI with this test's environment: the raw result. */
  raw(args: (string | number)[], opts: { input?: string, cwd?: string } = {}): Run {
    return cliRun(args, { env: this.env, ...opts })
  }

  /** Run the CLI; fail the test on a non-zero exit unless check is false; the parsed stdout. */
  cli(args: (string | number)[], opts: { input?: string, cwd?: string, check?: boolean } = {}): Json {
    const r = this.raw(args, opts)
    if ((opts.check ?? true) && r.status !== 0) assert.fail(`${JSON.stringify(args)}: ${r.stderr || r.stdout}`)
    return parsed(r)
  }

  async cliAsync(args: (string | number)[]): Promise<Json> {
    const r = await cliRunAsync(args, { env: this.env })
    if (r.status !== 0) assert.fail(`${JSON.stringify(args)}: ${r.stderr || r.stdout}`)
    return parsed(r)
  }

  /** git with a fixed author and committer; its trimmed stdout. Throws on a non-zero exit. */
  git(args: string[], cwd?: string, env: Env = { ...process.env, ...GIT_ENV }): string {
    const r = spawnSync('git', args, { cwd, env: env as NodeJS.ProcessEnv, encoding: 'utf8' })
    if (r.error) throw r.error
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }

  /** A process in its own session (like Popen(start_new_session=True)), killed after the test. */
  detached(cmd: string, args: string[]): number {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.unref()
    const pid = child.pid!
    this.addCleanup(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } })
    return pid
  }

  /** A directory of symlinks to every command on PATH except the given names. */
  pathWithout(names: string[]): string {
    const fake = join(this.tmp, 'bin')
    mkdirSync(fake)
    for (const d of (process.env.PATH ?? '').split(delimiter)) {
      let entries: string[]
      try {
        if (!statSync(d).isDirectory()) continue
        entries = readdirSync(d)
      } catch {
        continue
      }
      for (const name of entries) {
        if (!names.includes(name) && !existsSync(join(fake, name)) && !isLink(join(fake, name))) symlinkSync(join(d, name), join(fake, name))
      }
    }
    return fake
  }
}

function isLink(p: string): boolean {
  try {
    readlinkSync(p)
    return true
  } catch {
    return false
  }
}

/** True while a process exists and is not a zombie. */
export function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0] !== 'Z'
  } catch {
    return false
  }
}

/** Pids of live processes whose /proc cmdline is exactly cmdline (NUL separated) and whose working
 * directory is under the given directory (this test's own, not another run's). */
export function procsRunning(cmdline: string, under: string): number[] {
  const found: number[] = []
  let root = resolve(under)
  try { root = realpathSync(under) } catch { /* removed: compare as given */ }
  for (const name of readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue
    try {
      if (readFileSync(`/proc/${name}/cmdline`, 'latin1') === cmdline && alive(Number(name)) && realpathSync(`/proc/${name}/cwd`).startsWith(root)) {
        found.push(Number(name))
      }
    } catch { /* gone or not ours */ }
  }
  return found
}

export function killAll(pids: number[]) {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
}

/** A stand-in for the gh CLI, written as an executable node script at `path`: it answers
 * `gh api <path>` from the JSON file in $FAKE_GH named after the path ('/' and '?', and '&' when
 * `amp`, replaced by '_'). `refusal` set: `gh api graphql` fails with it on stderr. `missing`:
 * what a path without a file gets, a 404 failure or '{}'. */
export function writeFakeGh(path: string, opts: { refusal?: string, missing: '404' | '{}', amp?: boolean }) {
  const chars = opts.amp ? '[/?&]' : '[/?]'
  writeFileSync(path, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const refusal = ${JSON.stringify(opts.refusal ?? null)}
if (refusal !== null && args[0] === 'api' && args[1] === 'graphql') {
  process.stderr.write(refusal)
  process.exit(1)
}
const f = path.join(process.env.FAKE_GH, args[1].replace(/${chars}/g, '_') + '.json')
if (!fs.existsSync(f)) {
  ${opts.missing === '404' ? "process.stderr.write('HTTP 404: ' + args[1])\n  process.exit(1)" : "process.stdout.write('{}')\n  process.exit(0)"}
}
process.stdout.write(fs.readFileSync(f, 'utf8'))
`)
  chmodSync(path, 0o755)
}

export const sleep = (secs: number) => new Promise((r) => setTimeout(r, secs * 1000))
