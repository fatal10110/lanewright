// Golden prompts: every prompt function of the engine called with fixed inputs
// (tests/cli/golden-prompts.ts), kept in tests/golden/ so a change to a prompt shows in the diff.
//
//   node scripts/capture-golden.mjs           rewrite tests/golden/prompts-*.txt
//   node scripts/capture-golden.mjs --check   compare with tests/golden/ (exit 1 on a difference)
//
// tests/cli/engine-golden.test.ts runs the same comparison in `npm run check`.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'tsx/esm/api'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const GOLDEN = join(ROOT, 'tests/golden')

register()
const { goldenFiles } = await import('../tests/cli/golden-prompts.ts')
const files = goldenFiles()
const existing = (existsSync(GOLDEN) ? readdirSync(GOLDEN, { withFileTypes: true }) : []).filter((e) => e.isFile() && e.name.endsWith('.txt')).map((e) => e.name)

if (process.argv.includes('--check')) {
  const bad = [...new Set([...existing, ...Object.keys(files)])].sort()
    .filter((f) => !existing.includes(f) || files[f] !== readFileSync(join(GOLDEN, f), 'utf8'))
  if (bad.length) {
    console.log(`golden prompts differ: ${bad.join(', ')}\nIf a prompt changed on purpose, run node scripts/capture-golden.mjs and commit tests/golden/.`)
    process.exit(1)
  }
  console.log(`golden prompts: ${existing.length} files match`)
} else {
  mkdirSync(GOLDEN, { recursive: true })
  for (const f of existing) rmSync(join(GOLDEN, f))
  for (const [f, text] of Object.entries(files)) writeFileSync(join(GOLDEN, f), text)
  console.log(`golden prompts: wrote ${Object.keys(files).length} files to tests/golden/`)
}
