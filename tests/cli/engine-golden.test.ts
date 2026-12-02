// The engine sends the golden prompts: scripts/capture-golden.mjs runs the simulation against the
// built engine/lanes.js and compares each scenario's normalized prompt set with tests/golden/.
// Five captures in a row, so timing left in the simulation shows up as a failure here.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RUNS = 5

test(`the engine sends the golden prompts in every sim scenario, ${RUNS} captures in a row`, () => {
  const r = spawnSync(process.execPath, ['scripts/capture-golden.mjs', '--check', '--runs', String(RUNS)], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}\nIf a prompt changed on purpose, rerun node scripts/capture-golden.mjs and commit tests/golden/.`)
  assert.equal(r.stdout.match(/scenarios match/g)?.length, RUNS, r.stdout)
})
