// `npm run check`: the whole verify, in order, stopping at the first failure.
//   1 type-check  2 build  3 generated files fresh  4 check-engine  5 simulation (sim/scenarios, after
//   the build: one scenario runs the built engine/lanes.js)
//   6 Python unittests against the reference CLI  7 the same against the Node CLI
//   8 TypeScript tests under tests/cli (only when there are any)
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activeOutputs } from './build.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts })
  if (r.error) throw r.error
  return r.status === 0
}

// A generated file whose source exists must match what git has: a worktree change (the build
// rewrote it) or an untracked output means the committed copy is stale or missing. Staged copies
// count as committed, so `git add` of the source and its output is enough before a commit.
function fresh() {
  const outputs = activeOutputs(ROOT).map((o) => o.output)
  if (!outputs.length) {
    console.log('fresh: no generated files yet')
    return true
  }
  const r = spawnSync('git', ['status', '--porcelain', '--', ...outputs], { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) {
    console.error(r.stderr)
    return false
  }
  const stale = r.stdout.split('\n').filter((l) => l.length > 2 && (l.startsWith('??') || l[1] !== ' '))
  if (stale.length) {
    console.error(`fresh: generated files differ from git; commit them with their sources:\n${stale.join('\n')}`)
    run('git', ['--no-pager', 'diff', '--stat', '--', ...outputs])
    return false
  }
  console.log(`fresh: ${outputs.join(', ')} up to date`)
  return true
}

// Every *.test.ts under dir, through node:test (each file in its own process). The simulation adds
// --test-force-exit: a failed scenario can leave the engine's fake agents waiting, and the other
// files still report.
function tsTests(dir, flags = []) {
  const abs = join(ROOT, dir)
  const files = existsSync(abs)
    ? readdirSync(abs, { recursive: true }).filter((f) => String(f).endsWith('.test.ts')).sort()
      .map((f) => relative(ROOT, join(abs, String(f))))
    : []
  if (!files.length) {
    console.log(`ts tests: none under ${dir} yet`)
    return true
  }
  return run(process.execPath, ['--import', 'tsx', '--test', ...flags, ...files])
}

const steps = [
  ['type-check', () => run(process.execPath, ['scripts/typecheck.mjs'])],
  ['build', () => run(process.execPath, ['scripts/build.mjs'])],
  ['fresh', fresh],
  ['check-engine', () => run(process.execPath, ['scripts/check-engine.mjs'])],
  ['simulation', () => tsTests('sim/scenarios', ['--test-force-exit'])],
  ['python tests', () => run('python3', ['-m', 'unittest', 'discover', '-s', 'tests'])],
  ['python tests (Node CLI)', () => run('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], { env: { ...process.env, LW_CLI: 'node cli/lw.mjs' } })],
  ['ts tests', () => tsTests('tests/cli')],
]

for (const [name, step] of steps) {
  console.log(`\n== ${name}`)
  if (!step()) {
    console.error(`\ncheck: ${name} failed`)
    process.exit(1)
  }
}
console.log('\ncheck: all steps passed')
