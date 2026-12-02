// Golden prompts: the prompts the engine sends in every simulation scenario, kept in
// tests/golden/ so a refactor of the engine can show that no prompt changed.
//
//   node scripts/capture-golden.mjs            capture 5 times; write tests/golden/ only when all 5
//                                              captures are identical
//   node scripts/capture-golden.mjs --check    capture once and compare with tests/golden/
//   node scripts/capture-golden.mjs --check --runs 5
//
// A capture runs `sim/lanes_sim.mjs` in a child process with the hook globalThis.__LW_CAPTURE set:
// the sim's world() records every agent() prompt with the stack of the world() call, and the
// scenario is the nearest `// <id>. ` comment above the first frame outside world() and run().
// The sim's timing varies from run to run, so each scenario keeps a de-duplicated, sorted set of
// normalized prompts: the values of the claim arguments --holding and --done, and the worker
// a lane prompt names (`(worker w2)`: two workers race for the lanes of one graph), are replaced
// by placeholders. Only prompts are recorded, never agent labels, so a restart suffix (`impl:a#2`)
// never reaches the goldens.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SIM = join(ROOT, 'sim/lanes_sim.mjs')
const GOLDEN = join(ROOT, 'tests/golden')
const SEP = '\n======== prompt ========\n'

export function normalize(prompt) {
  return prompt
    .replace(/ --holding \S+/g, ' --holding <holding>')
    .replace(/ --done \S+/g, ' --done <done>')
    .replace(/\(worker [^)\s]+\)/g, '(worker <worker>)')
}

// The scenario id of the sim line that created the world: the last `// <id>. ` header above it.
function scenarioOf(stack, headers) {
  for (const frame of stack.split('\n').slice(1)) {
    if (/^\s*at (world|run) /.test(frame)) continue
    const m = frame.match(/lanes_sim\.mjs:(\d+):\d+/)
    if (!m) continue
    const line = Number(m[1])
    let id = null
    for (const h of headers) if (h.line <= line) id = h.id
    if (id) return id
    break
  }
  throw new Error('a prompt came from outside any scenario:\n' + stack)
}

async function child(out) {
  const headers = readFileSync(SIM, 'utf8').split('\n')
    .map((t, i) => [t.match(/^\/\/ (\d+[a-z]?)\. /), i + 1])
    .filter(([m]) => m).map(([m, line]) => ({ id: m[1], line }))
  const sets = {}
  globalThis.__LW_CAPTURE = (stack, prompt) => {
    const id = scenarioOf(stack, headers)
    ;(sets[id] ||= new Set()).add(normalize(String(prompt)))
  }
  await import(pathToFileURL(SIM).href)
  const res = {}
  for (const id of Object.keys(sets).sort(byId)) res[id] = [...sets[id]].sort()
  writeFileSync(out, JSON.stringify(res))
}

function byId(a, b) {
  return parseInt(a) - parseInt(b) || a.localeCompare(b)
}

const fileOf = id => `scenario-${id.replace(/^\d+/, n => n.padStart(2, '0'))}.txt`

function capture() {
  const dir = mkdtempSync(join(tmpdir(), 'lw-golden-'))
  try {
    const out = join(dir, 'capture.json')
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', out], { cwd: ROOT, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`the simulation failed during the capture:\n${r.stdout}\n${r.stderr}`)
    return JSON.parse(readFileSync(out, 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function render(res) {
  const files = {}
  for (const [id, prompts] of Object.entries(res)) {
    for (const p of prompts) if (p.includes(SEP.trim())) throw new Error(`a prompt of scenario ${id} holds the separator`)
    files[fileOf(id)] = prompts.map(p => SEP.slice(1) + p).join('\n') + '\n'
  }
  return files
}

function readGolden() {
  const files = {}
  for (const f of readdirSync(GOLDEN).filter(f => /^scenario-.*\.txt$/.test(f)).sort()) files[f] = readFileSync(join(GOLDEN, f), 'utf8')
  return files
}

// The differences between two file sets, one line each (prompt-level for a changed file).
export function diff(want, got) {
  const out = []
  for (const f of new Set([...Object.keys(want), ...Object.keys(got)])) {
    if (want[f] === got[f]) continue
    if (want[f] === undefined) { out.push(`${f}: not in tests/golden/`); continue }
    if (got[f] === undefined) { out.push(`${f}: the scenario sent no prompt`); continue }
    const w = new Set(want[f].split(SEP)), g = new Set(got[f].split(SEP))
    const missing = [...w].filter(p => !g.has(p)), extra = [...g].filter(p => !w.has(p))
    out.push(`${f}: ${missing.length} golden prompt(s) not sent, ${extra.length} new prompt(s)`)
    for (const p of extra.slice(0, 2)) out.push(`  new: ${p.slice(0, 300).replace(/\n/g, '\\n')}`)
    for (const p of missing.slice(0, 2)) out.push(`  missing: ${p.slice(0, 300).replace(/\n/g, '\\n')}`)
  }
  return out
}

export function check(runs = 1) {
  const want = readGolden()
  const fails = []
  for (let i = 1; i <= runs; i++) {
    const d = diff(want, render(capture()))
    if (d.length) fails.push(`run ${i}:`, ...d)
    else console.log(`golden run ${i}/${runs}: ${Object.keys(want).length} scenarios match`)
  }
  return fails
}

function write(runs = 5) {
  let first = null
  for (let i = 1; i <= runs; i++) {
    const files = render(capture())
    if (first) {
      const d = diff(first, files)
      if (d.length) throw new Error(`capture ${i} differs from capture 1; nothing written:\n${d.join('\n')}`)
    } else first = files
    console.log(`capture ${i}/${runs}: ${Object.keys(files).length} scenarios`)
  }
  mkdirSync(GOLDEN, { recursive: true })
  for (const f of Object.keys(readGolden())) rmSync(join(GOLDEN, f))
  for (const [f, text] of Object.entries(first)) writeFileSync(join(GOLDEN, f), text)
  console.log(`wrote ${Object.keys(first).length} files to tests/golden/`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const runs = argv.includes('--runs') ? Number(argv[argv.indexOf('--runs') + 1]) : null
  if (argv[0] === '--child') await child(argv[1])
  else if (argv.includes('--check')) {
    const fails = check(runs || 1)
    if (fails.length) {
      console.error(fails.join('\n'))
      process.exitCode = 1
    }
  } else write(runs || 5)
}
