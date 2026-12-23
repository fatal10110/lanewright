// The Node toolchain (scripts/check-engine.ts, scripts/build.ts, the engine and CLI
// tsconfigs). The tests skip without `npm ci` (typescript, esbuild).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { ROOT } from './helpers.ts'
import type { Run } from './helpers.ts'

const HAVE_DEPS = isDir(join(ROOT, 'node_modules', 'typescript')) && isDir(join(ROOT, 'node_modules', 'esbuild'))
const skip = HAVE_DEPS ? false : 'needs node and `npm ci`'

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function node(args: string[], cwd = ROOT): Run {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', input: '' })
  if (r.error) throw r.error
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

/** A scratch dir inside the repository (a dot directory, which the type-check skips) so that
 * node_modules resolves the way it does for the real sources. */
class ToolingCase {
  readonly tmp: string

  constructor(t: TestContext) {
    this.tmp = mkdtempSync(join(ROOT, '.tmp-tooling-'))
    t.after(() => rmSync(this.tmp, { recursive: true, force: true }))
  }

  write(rel: string, text: string): string {
    const path = join(this.tmp, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }
}

// ---- CheckEngineTest --------------------------------------------------------

const META = "export const meta = { name: 'x', phases: [{ title: 'A', n: -1, ok: true, none: null }] }\n"

function check(c: ToolingCase, body: string, meta = META): Run {
  return node(['--import', 'tsx', 'scripts/check-engine.ts', c.write('lanes.js', meta + body)])
}

test('current engine passes', { skip }, () => {
  const r = node(['--import', 'tsx', 'scripts/check-engine.ts'])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes('check-engine: ok'), r.stdout)
})

test('engine with Date.now fails', { skip }, (t) => {
  const c = new ToolingCase(t)
  let src = readFileSync(join(ROOT, 'engine', 'lanes.js'), 'utf8')
  src = src.replace('\nreturn await __lw.main(', '\nconst t = Date.now()\nreturn await __lw.main(')
  assert.ok(src.includes('Date.now()'))
  const r = node(['--import', 'tsx', 'scripts/check-engine.ts', c.write('lanes.js', src)])
  assert.equal(r.status, 1)
  assert.ok(r.stderr.includes('forbidden in the engine: Date'), r.stderr)
})

test('each forbidden use fails', { skip }, async (t) => {
  const c = new ToolingCase(t)
  const cases: Record<string, string> = {
    'const t = Date.now()': 'Date',
    'const d = new Date()': 'Date',
    'const r = Math.random()': 'Math.random',
    "const r = Math['random']()": 'Math.random',
    'const t = performance.now()': 'performance',
    'const u = crypto.randomUUID()': 'crypto',
    'setTimeout(() => 1, 5)': 'setTimeout',
    'const e = process.env.HOME': 'process',
    'const { env } = process': 'process',
    "const fs = require('fs')": 'require(',
    "import fs from 'node:fs'": 'import',
    "const m = await import('node:fs')": 'import',
    'const u = import.meta.url': 'import',
    "export { x } from './x.js'": 'import',
  }
  for (const [body, word] of Object.entries(cases)) {
    await t.test(`body=${body}`, () => {
      const r = check(c, body + '\nreturn 1\n')
      assert.equal(r.status, 1, r.stdout)
      assert.ok(r.stderr.includes(`forbidden in the engine: ${word}`), r.stderr)
    })
  }
})

test('words in strings, comments and property names pass', { skip }, (t) => {
  const c = new ToolingCase(t)
  const body = [
    '// the process waits on Date and crypto; setTimeout is not available',
    "const note = 'process the Date with crypto, performance, require(x), import x, Math.random'",
    "const tpl = `no ${note} setTimeout ${'process'}`",
    "const o = { process: 1, Date: 2, crypto() { return 3 }, 'setTimeout': 4 }",
    'const v = o.process + o.Date + state.performance',
    'const { process: p } = o',
    'return await main(note, tpl, v, p)',
    '',
  ].join('\n')
  const r = check(c, body)
  assert.equal(r.status, 0, r.stderr)
})

test('meta must be a pure literal', { skip }, async (t) => {
  const c = new ToolingCase(t)
  const cases: Record<string, string> = {
    'export const meta = { name: NAME }\n': 'NAME',
    'export const meta = { name: `a${b}` }\n': '`a${b}`',
    'export const meta = { name: f() }\n': 'f()',
    'export const meta = { ...base }\n': '...base',
    'export const meta = { [k]: 1 }\n': '[k]',
    'export const meta = { name }\n': 'name',
    "export const meta = { phases: ['a', x] }\n": 'x',
    "export let meta = { name: 'x' }\n": 'const',
    "const meta = { name: 'x' }\n": 'exactly one',
  }
  for (const [meta, shown] of Object.entries(cases)) {
    await t.test(`meta=${meta.trim()}`, () => {
      const r = check(c, 'return 1\n', meta)
      assert.equal(r.status, 1, r.stdout)
      assert.ok(r.stderr.includes(shown), r.stderr)
    })
  }
})

test('syntax error fails', { skip }, (t) => {
  const c = new ToolingCase(t)
  const r = check(c, 'const = 1\n')
  assert.equal(r.status, 1)
  assert.ok(r.stderr.includes('syntax error'), r.stderr)
})

// ---- EngineTsconfigTest -----------------------------------------------------

function tsc(c: ToolingCase, base: string, source: string): Run {
  c.write('x.ts', source)
  c.write('tsconfig.json', JSON.stringify({ extends: join(ROOT, base), include: ['x.ts'] }))
  return node([join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', c.tmp, '--pretty', 'false'])
}

test('engine rejects node modules and globals', { skip }, async (t) => {
  const c = new ToolingCase(t)
  const cases: Record<string, string> = {
    "import fs from 'node:fs'\nexport const n = fs\n": "Cannot find name 'node:fs'",
    'export const e = process.env\n': "Cannot find name 'process'",
    'setTimeout(() => 1, 5)\n': "Cannot find name 'setTimeout'",
  }
  for (const [source, error] of Object.entries(cases)) {
    await t.test(`source=${source.trim()}`, () => {
      const r = tsc(c, 'src/engine/tsconfig.json', source)
      assert.notEqual(r.status, 0)
      assert.ok(r.stdout.includes(error), r.stdout)
    })
  }
})

test('engine accepts es2022', { skip }, (t) => {
  const c = new ToolingCase(t)
  const r = tsc(c, 'src/engine/tsconfig.json', 'export const y: boolean = Object.hasOwn({}, "a")\n')
  assert.equal(r.status, 0, r.stdout)
})

test('cli accepts node', { skip }, (t) => {
  const c = new ToolingCase(t)
  const r = tsc(c, 'src/cli/tsconfig.json', "import fs from 'node:fs'\nexport const n: boolean = fs.existsSync(process.cwd())\nsetTimeout(() => 1, 5)\n")
  assert.equal(r.status, 0, r.stdout)
})

// ---- BuildTest --------------------------------------------------------------

test('no sources builds nothing', { skip }, (t) => {
  const c = new ToolingCase(t)
  const r = node(['--import', 'tsx', 'scripts/build.ts', c.tmp])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes('nothing to build'), r.stdout)
  assert.deepEqual(readdirSync(c.tmp), [])
})

test('builds each output from its source', { skip }, (t) => {
  const c = new ToolingCase(t)
  c.write('src/engine/meta.json', '{"name": "demo", "phases": [{"title": "A"}]}')
  c.write('src/engine/util.ts', 'export const twice = (n: number): number => n * 2\n')
  c.write('src/engine/main.ts', [
    "import { twice } from './util.ts'",
    'type Api = { agent: unknown; parallel: unknown; log: (s: string) => void; phase: unknown }',
    'export async function main(api: Api, args: { n: number }): Promise<number> {',
    "  api.log('main ran')",
    '  return twice(args.n)',
    '}',
    '',
  ].join('\n'))
  c.write('src/cli/main.ts', "console.log('main says ' + process.argv.length)\n")
  c.write('src/cli/entry.ts', "console.log('entry')\nawait import('./lw-main.mjs')\n")
  mkdirSync(join(c.tmp, 'cli'))
  mkdirSync(join(c.tmp, 'engine'))

  let r = node(['--import', 'tsx', 'scripts/build.ts', c.tmp])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes('cli/lw.mjs, cli/lw-main.mjs, engine/lanes.js'), r.stdout)

  const engine = readFileSync(join(c.tmp, 'engine', 'lanes.js'), 'utf8')
  const lines = engine.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  assert.ok(lines[0]!.includes('GENERATED'))
  assert.ok(lines[0]!.includes('Do not edit'))
  assert.equal(lines[1], 'export const meta = {')
  assert.ok(engine.includes('var __lw = (() => {'))
  assert.equal(lines.at(-2), 'const LW_BAKED = null') // the line lw engine replaces
  assert.equal(lines.at(-1), 'return await __lw.main({ agent, parallel, log, phase }, args, LW_BAKED)')
  assert.equal(node(['--import', 'tsx', 'scripts/check-engine.ts', join(c.tmp, 'engine', 'lanes.js')]).status, 0)

  // Run it the way the Workflow tool (and the simulation) does: a script body with the globals.
  r = node(['--input-type=module', '-e', [
    "import { readFileSync } from 'node:fs'",
    "const src = readFileSync(process.argv[1], 'utf8').replace('export const meta =', 'const meta =')",
    'const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor',
    'const logs = []',
    "const r = await new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)({ n: 21 }, null, null, (s) => logs.push(s), null)",
    'console.log(JSON.stringify({ r, logs }))',
    '',
  ].join('\n'), join(c.tmp, 'engine', 'lanes.js')])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { r: 42, logs: ['main ran'] })

  const entry = join(c.tmp, 'cli', 'lw.mjs')
  const text = readFileSync(entry, 'utf8').split(/\r?\n/)
  assert.equal(text[0], '#!/usr/bin/env node')
  assert.ok(text[1]!.includes('GENERATED'))
  accessSync(entry, constants.X_OK)
  assert.ok(readFileSync(join(c.tmp, 'cli', 'lw-main.mjs'), 'utf8').split(/\r?\n/)[0]!.includes('GENERATED'))
  const run = spawnSync(entry, ['a'], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout, 'entry\nmain says 3\n')
})

test('only existing sources are built', { skip }, (t) => {
  const c = new ToolingCase(t)
  c.write('src/cli/main.ts', "console.log('main')\n")
  mkdirSync(join(c.tmp, 'cli'))
  const hand = c.write('engine/lanes.js', '// hand-written\n')
  const r = node(['--import', 'tsx', 'scripts/build.ts', c.tmp])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(join(c.tmp, 'cli', 'lw-main.mjs')))
  assert.ok(!existsSync(join(c.tmp, 'cli', 'lw.mjs')))
  assert.equal(readFileSync(hand, 'utf8'), '// hand-written\n')
})
